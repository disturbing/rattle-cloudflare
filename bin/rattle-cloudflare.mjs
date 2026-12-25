#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { askSession, dev } from './dev.mjs';
import { cache, native, pins, toolchain } from './toolchain.mjs';

// Exports the module's mutable globals, so that the host can put a finished instance back as it was when new, and reuse it.
// That needs memory and globals to be all that a program can change, so a module that changes more is left as it is.
async function exportState(bytes) {
  const { default: binaryen } = await import('binaryen');
  const module = binaryen.readBinary(bytes);
  try {
    if (/\b(table\.(set|grow|fill|copy|init)|(data|elem)\.drop)\b/.test(module.emitText())) return { bytes, isMemoryOnly: false };
    let isMemoryOnly = true;
    for (let index = 0; index < module.getNumGlobals(); index++) {
      const { name, module: from, mutable } = binaryen.getGlobalInfo(module.getGlobalByIndex(index));
      if (mutable) isMemoryOnly = false;
      if (mutable && !from) module.addGlobalExport(name, `state:${index}`);
    }
    return { bytes: module.emitBinary(), isMemoryOnly };
  } finally {
    module.dispose();
  }
}

// Unsigned LEB128, from `at.now` on.
function number(bytes, at) {
  let value = 0;
  for (let shift = 1; ; shift *= 128) {
    const byte = bytes[at.now++];
    value += (byte & 127) * shift;
    if (byte < 128) return value;
  }
}

// How many pages the memory that a module imports has to have. 0 if it makes its own.
function importedPages(bytes) {
  const at = { now: 8 };
  while (at.now < bytes.length) {
    const id = bytes[at.now++], size = number(bytes, at), end = at.now + size;
    if (id === 2) {
      for (let left = number(bytes, at); left > 0; left--) {
        for (const _ of ['module', 'name']) { const length = number(bytes, at); at.now += length; }
        const kind = bytes[at.now++];
        if (kind === 0) number(bytes, at);
        else if (kind === 2) { at.now++; return number(bytes, at); }
        else throw new Error(`the module imports something of kind ${kind}`);
      }
      return 0;
    }
    at.now = end;
  }
  return 0;
}

// Notes for the host, in a section of the module, what it can't ask the engine for.
function annotate(bytes, notes) {
  const name = Buffer.from('rattle-cloudflare'), body = Buffer.concat([Buffer.from([name.length]), name, Buffer.from(JSON.stringify(notes))]);
  if (body.length > 127) throw new Error('too much to note');
  return Buffer.concat([bytes, Buffer.from([0, body.length]), body]);
}

// `rattle build` exports every function. Only the entry, its last, is called from outside, and wasm-opt can then do more.
async function keepEntry(bytes, entry) {
  const { default: binaryen } = await import('binaryen');
  const module = binaryen.readBinary(bytes);
  try {
    for (const { name } of WebAssembly.Module.exports(new WebAssembly.Module(bytes))) if (name !== entry) module.removeExport(name);
    return module.emitBinary();
  } finally {
    module.dispose();
  }
}

const usage = 'usage: rattle-cloudflare init FOLDER\n       rattle-cloudflare dev [WRANGLER OPTION]...\n       rattle-cloudflare build [ROOT.rs] [--out DIR] [--object CLASS]... [--workflow CLASS]... [--stack-size BYTES] [--no-optimize]\n       rattle-cloudflare check [ROOT.rs] [--rattle FOLDER] [--explain]';
const here = dirname(dirname(fileURLToPath(import.meta.url)));
// The features that workerd has and that the backend emits. Not --all-features, which writes encodings V8 refuses.
const features = ['bulk-memory', 'bulk-memory-opt', 'sign-ext', 'mutable-globals', 'nontrapping-float-to-int',
  'multivalue', 'simd', 'reference-types'].map((name) => `--enable-${name}`);

// Ends the build because the program doesn't compile. `wrangler dev` holds back every request after a build that failed, so for
// it the build succeeds with a Worker that answers with the compiler's message, until the next change.
function refuse(message) {
  process.stderr.write(message);
  if (process.env.WRANGLER_COMMAND !== 'dev') process.exit(1);
  const lines = [
    `const message = ${JSON.stringify(`This Worker doesn't compile:\n\n${message}`)};`,
    'const refuse = () => { throw new Error(message); };',
    "const fetch = () => new Response(message, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } });",
    "import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers';",
    // Every method that another Worker may call gives the message too.
    'const refusing = (Base) => class extends Base {',
    '  constructor(context, env) {',
    '    super(context, env);',
    "    return new Proxy(this, { get: (target, name, self) => (typeof name !== 'string' || name === 'then' || name in target",
    '      ? Reflect.get(target, name, self) : refuse) });',
    '  }',
    '  fetch() { return fetch(); }',
    '};',
    values.entrypoint.includes('default') ? 'export default refusing(WorkerEntrypoint);'
      : 'export default { fetch, scheduled: refuse, queue: refuse, email: refuse };',
    ...values.entrypoint.filter((name) => name !== 'default').map((name) => `export const ${name} = refusing(WorkerEntrypoint);`),
    ...values.object.map((name) => `export const ${name} = refusing(DurableObject);`),
  ];
  lines.push(...values.workflow.map((name) => `export class ${name} extends WorkflowEntrypoint { run() { refuse(); } }`));
  writeFileSync(join(out, 'shim.mjs'), `${lines.join('\n')}\n`);
  process.exit(0);
}

// Runs the compiler. What it writes on standard error is shown, and kept in case it fails.
function compile(program, parameters) {
  const { status, signal, stderr, error } = spawnSync(program, parameters, { stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 28 });
  if (error) refuse(`rattle-cloudflare: can't run ${program}: ${error.message}\n`);
  // Paths as seen from here. In the container the program is in /app.
  const source = native ? join(dirname(root), '/') : '/app/';
  if (status !== 0) refuse(stderr.replaceAll(`--> ${source}`, () => `--> ${join(relative(process.cwd(), dirname(root)), '/')}`) || `rattle-cloudflare: the compiler ended with ${signal ?? status}\n`);
  process.stderr.write(stderr);
}

// Makes a project from the template, named after its folder.
function init(folder) {
  const name = basename(folder);
  if (!/^[a-z0-9]([a-z0-9-]{0,52}[a-z0-9])?$/.test(name)) {
    console.error(`rattle-cloudflare: ${name}: use at most 54 lower-case letters, digits and dashes, as this is the Worker's name too`);
    process.exit(2);
  }
  if (existsSync(folder) && readdirSync(folder).length > 0) {
    console.error(`rattle-cloudflare: ${folder} isn't empty`);
    process.exit(2);
  }
  cpSync(join(here, 'template'), folder, { recursive: true });
  // The same skill, where Codex and other agents look for it.
  cpSync(join(here, 'template/.claude/skills'), join(folder, '.agents/skills'), { recursive: true });
  // npm would leave out a file that is called .gitignore.
  renameSync(join(folder, 'gitignore'), join(folder, '.gitignore'));
  for (const file of ['package.json', 'wrangler.jsonc']) {
    const path = join(folder, file);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"name": "rattle-worker"', `"name": "${name}"`));
  }
  console.error(`rattle-cloudflare: made ${folder}. Next, in that folder: npm install, and npm run dev`);
}

// This proves, and builds nothing. It has options of its own.
if (process.argv[2] === 'check') {
  const { check } = await import('./check.mjs');
  process.exit(check(process.argv.slice(3)));
}

// Its options are Wrangler's.
if (process.argv[2] === 'dev') {
  process.exit(await dev(process.argv.slice(3), process.env.RATTLE_CLOUDFLARE_COMPILER && resolve(process.env.RATTLE_CLOUDFLARE_COMPILER), cache));
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    out: { type: 'string', default: 'build' },
    object: { type: 'string', multiple: true, default: [] },
    workflow: { type: 'string', multiple: true, default: [] },
    entrypoint: { type: 'string', multiple: true, default: [] },
    'stack-size': { type: 'string', default: '1048576' },
    // `wrangler dev` builds after every change, where a short wait matters more than speed or size.
    optimize: { type: 'boolean', default: process.env.WRANGLER_COMMAND !== 'dev' },
  },
});
if (positionals[0] === 'init' && positionals.length === 2) {
  init(resolve(positionals[1]));
  process.exit(0);
}
if (positionals[0] !== 'build' || positionals.length > 2) {
  console.error(usage);
  process.exit(2);
}
for (const name of [...values.object, ...values.workflow, ...values.entrypoint]) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error(`${name}: not the name of a class`);
}
const root = resolve(positionals[1] ?? 'src/main.rs');
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
// In plain Rattle, a wrong index or an overflow is for a proof to rule out. This build checks no proof, so such code would
// go on with a wrong number, or write over other memory. A `.rs` file is always in the dialect that panics instead.
const unchecked = readdirSync(dirname(root), { recursive: true }).filter((name) => name.endsWith('.rt')
  && !/^#!\[dialect\(Rust\)\]/m.test(readFileSync(join(dirname(root), name), 'utf8')));
if (unchecked.length > 0) {
  refuse(`error: this build checks no proof, so indexes and overflow in ${unchecked.sort().join(', ')} would go unchecked.\nName it .rs, or start it with #![dialect(Rust)].\n`);
}
// An unpacked release of our own compiler, with `bin/rattle` and `library`, to try before it is pinned.
const own = process.env.RATTLE_CLOUDFLARE_COMPILER;
const home = own ? resolve(own) : await toolchain();
if (own && values['stack-size'] !== '1048576') throw new Error('this compiler has no choice of stack size');

// Compiles everything to raw.wasm in `out`.
function compileAll() {
  const stack = values['stack-size'];
  // The worker crate is compiled once for each version of its source and of the way it is compiled.
  const version = createHash('sha256').update(readFileSync(join(here, 'bin/compile.sh')));
  if (own) version.update(readFileSync(join(home, 'bin/rattle')));
  const level = values.optimize ? '-O3' : '';
  for (const name of readdirSync(join(here, 'worker/src')).sort()) version.update(`\n${name}\n`).update(readFileSync(join(here, 'worker/src', name)));
  const crates = own ? join(cache, 'own-worker') : `${home}-worker`, crate = join(crates, version.digest('hex').slice(0, 32));
  mkdirSync(crates, { recursive: true });
  // It is made in a private folder and renamed at the end, so it is whole or absent.
  const isNew = !existsSync(crate), compiled = isNew ? mkdtempSync(join(crates, 'partial-')) : crate;
  if (isNew) process.on('exit', () => rmSync(compiled, { recursive: true, force: true }));
  if (native) {
    compile(join(here, 'bin/compile.sh'), [home, join(here, 'worker/src/lib.rs'), root, out, stack, compiled, level]);
  } else {
    // The container has no network.
    compile('docker', ['run', '--rm', '--platform', 'linux/amd64', '--network', 'none',
      '-v', `${home}:/toolchain:ro`, '-v', `${here}/bin:/tool:ro`, '-v', `${here}/worker:/worker:ro`,
      '-v', `${dirname(root)}:/app:ro`, '-v', `${compiled}:/compiled`, '-v', `${out}:/out`, pins.linux.image,
      'bash', '/tool/compile.sh', '/toolchain', '/worker/src/lib.rs', `/app/${basename(root)}`, '/out', stack, '/compiled', level]);
  }
  if (isNew) {
    try {
      renameSync(compiled, crate);
    } catch (error) {
      if (!existsSync(crate)) throw error; // Another build finished first.
    }
  }
}

const raw = join(out, 'raw.wasm'), final = join(out, 'app.wasm');
// Under `rattle-cloudflare dev`, a compiler is waiting that needs only what changed.
const quick = own && !values.optimize ? await askSession(root) : undefined;
if (quick?.message) refuse(quick.message);
if (quick?.module) copyFileSync(quick.module, raw);
else compileAll();
// Only `rattle build` has the host make the memory. Its functions are f0, f1 and so on.
const pages = importedPages(readFileSync(raw));
const entry = pages > 0 && `f${WebAssembly.Module.exports(new WebAssembly.Module(readFileSync(raw))).filter(({ kind }) => kind === 'function').length - 1}`;
if (entry && values.optimize) writeFileSync(raw, await keepEntry(readFileSync(raw), entry));
if (values.optimize) {
  // The host gives a module of ours memory that is all zeros, so its data needs none.
  const wasmOpt = join(dirname(createRequire(import.meta.url).resolve('binaryen/package.json')), 'bin/wasm-opt');
  execFileSync(process.execPath, [wasmOpt, ...features, '-O3', '--strip-debug', ...(entry ? ['--zero-filled-memory'] : []), raw, '-o', final], { stdio: 'inherit' });
} else {
  copyFileSync(raw, final);
}
rmSync(raw);
const state = values.optimize ? await exportState(readFileSync(final)) : null;
if (entry) writeFileSync(final, annotate(readFileSync(final), { pages, entry, reusable: state?.isMemoryOnly ?? false }));
else if (state) writeFileSync(final, state.bytes);
if (!WebAssembly.validate(readFileSync(final))) throw new Error('the module that was built is not valid');
copyFileSync(join(here, 'runtime/host.mjs'), join(out, 'host.mjs'));
// Cloudflare finds the class of a Durable Object or a Workflow among the exports of the Worker's main module.
const exported = values.object.map((name) => `export const ${name} = createObject(program, '${name}');\n`);
const entrypoints = values.entrypoint.filter((name) => name !== 'default');
if (values.entrypoint.length > 0) exported.push("\nimport { createEntrypoint } from './host.mjs';\n");
exported.push(...entrypoints.map((name) => `export const ${name} = createEntrypoint(program, '${name}');\n`));
if (values.workflow.length > 0) {
  exported.push("\nimport { WorkflowEntrypoint } from 'cloudflare:workers';\nimport { NonRetryableError } from 'cloudflare:workflows';\n",
    "import { createWorkflow } from './host.mjs';\n",
    ...values.workflow.map((name) => `export const ${name} = createWorkflow({ WorkflowEntrypoint, NonRetryableError }, program, '${name}');\n`));
}
let shim = readFileSync(join(here, 'runtime/shim.mjs'), 'utf8');
// Only a class can have methods for other Workers.
if (values.entrypoint.includes('default')) shim = shim.replace('createWorker(program)', "createEntrypoint(program, 'default')");
writeFileSync(join(out, 'shim.mjs'), shim + exported.join(''));
console.error(`rattle-cloudflare: ${final} (${statSync(final).size} bytes${quick?.module ? ', compiled what changed' : ''})`);
