#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import binaryen from 'binaryen';
import { pins, toolchain } from './toolchain.mjs';

// Exports the module's mutable globals, so that the host can put a finished instance back as it was when new, and reuse it.
// That needs memory and globals to be all that a program can change, so a module that changes more is left as it is.
function exportState(bytes) {
  const module = binaryen.readBinary(bytes);
  try {
    if (/\b(table\.(set|grow|fill|copy|init)|(data|elem)\.drop)\b/.test(module.emitText())) return bytes;
    for (let index = 0; index < module.getNumGlobals(); index++) {
      const { name, module: from, mutable } = binaryen.getGlobalInfo(module.getGlobalByIndex(index));
      if (mutable && !from) module.addGlobalExport(name, `state:${index}`);
    }
    return module.emitBinary();
  } finally {
    module.dispose();
  }
}

const usage = 'usage: rattle-cloudflare build [ROOT.rs] [--out DIR] [--object CLASS]... [--stack-size BYTES] [--no-optimize]';
const here = dirname(dirname(fileURLToPath(import.meta.url)));
// The features that workerd has and that the backend emits. Not --all-features, which writes encodings V8 refuses.
const features = ['bulk-memory', 'bulk-memory-opt', 'sign-ext', 'mutable-globals', 'nontrapping-float-to-int',
  'multivalue', 'simd', 'reference-types'].map((name) => `--enable-${name}`);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    out: { type: 'string', default: 'build' },
    object: { type: 'string', multiple: true, default: [] },
    'stack-size': { type: 'string', default: '1048576' },
    optimize: { type: 'boolean', default: true },
  },
});
if (positionals[0] !== 'build' || positionals.length > 2) {
  console.error(usage);
  process.exit(2);
}
for (const name of values.object) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error(`--object ${name}: not the name of a class`);
}
const root = resolve(positionals[1] ?? 'src/main.rs');
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const home = await toolchain();

// The compiler is an x86-64 Linux program. Elsewhere it runs in a container that has no network.
const native = process.platform === 'linux' && process.arch === 'x64' && !process.env.RATTLE_CLOUDFLARE_DOCKER;
const stack = values['stack-size'];
if (native) {
  execFileSync(join(here, 'bin/compile.sh'), [home, join(here, 'worker/src/lib.rs'), root, out, stack], { stdio: 'inherit' });
} else {
  execFileSync('docker', ['run', '--rm', '--platform', 'linux/amd64', '--network', 'none',
    '-v', `${home}:/toolchain:ro`, '-v', `${here}/bin:/tool:ro`, '-v', `${here}/worker:/worker:ro`,
    '-v', `${dirname(root)}:/app:ro`, '-v', `${out}:/out`, pins.image,
    'bash', '/tool/compile.sh', '/toolchain', '/worker/src/lib.rs', `/app/${basename(root)}`, '/out', stack],
  { stdio: 'inherit' });
}

const raw = join(out, 'raw.wasm'), final = join(out, 'app.wasm');
if (values.optimize) {
  const wasmOpt = join(dirname(createRequire(import.meta.url).resolve('binaryen/package.json')), 'bin/wasm-opt');
  execFileSync(process.execPath, [wasmOpt, ...features, '-O3', '--strip-debug', raw, '-o', final], { stdio: 'inherit' });
} else {
  copyFileSync(raw, final);
}
rmSync(raw);
writeFileSync(final, exportState(readFileSync(final)));
if (!WebAssembly.validate(readFileSync(final))) throw new Error('the module that was built is not valid');
copyFileSync(join(here, 'runtime/host.mjs'), join(out, 'host.mjs'));
// Cloudflare finds a Durable Object's class among the exports of the Worker's main module.
const objects = values.object.map((name) => `export const ${name} = createObject(program, '${name}');\n`);
writeFileSync(join(out, 'shim.mjs'), readFileSync(join(here, 'runtime/shim.mjs'), 'utf8') + objects.join(''));
console.error(`rattle-cloudflare: ${final} (${statSync(final).size} bytes)`);
