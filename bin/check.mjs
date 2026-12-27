// `rattle-cloudflare check`: proves that a Worker's source never panics, and the rules in its contracts. Nothing here builds
// anything, and `build` proves nothing. A step of the compiler proves each part, and only its exit codes and files decide the answer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const usage = 'rattle-cloudflare check [ROOT.rs] [--rattle FOLDER] [--explain] [--fresh] [--threads COUNT]';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
// The program is proved as for x86-64 Linux, since no proof takes WebAssembly as its target. bin/compile.sh reads the same code
// but for one file of the library, core/src/num/fused.wasm32.rt, which has `mul_add` in place of the processor's instruction.
const target = 'x86_64-linux';
const library = ['core', 'os', 'access', 'global', 'alloc', 'heap', 'std'];
// The modules of `worker` that have no proof. The verdict refuses a program that needs one of their functions.
const unproved = {
  events: '`Worker` and its handlers (`serve` has a stand-in)', later: '`wait_until`', objects: 'Durable Objects', rpc: 'methods for other Workers',
  sockets: 'WebSockets of Durable Objects', workflows: 'Workflows', json: '`Json::parse`, `write`, `as_i64` and `JsonRef`',
  bindings: '`Binding`, `Ai`, `Cache` and other generic bindings',
};
// Says for the whole crate that no function panics. It goes on the first line, so that the lines keep their numbers.
const marks = '#![dialect(Rust)] #![never_panics] ';
// Answers each goal with Rattle's own tactic. AnTT checks the proof that it finds.
const automatic = 'pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic\n';

class Refusal extends Error {}

function stop(message) {
  throw new Refusal(message);
}

const filesIn = (folder) => (existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((name) => statSync(join(folder, name)).isFile()).sort() : []);

// A folder that disturbing/rattle's installer makes with RATTLE_PROOFS=1.
function findRattle(given) {
  const isWhole = (folder) => ['bin/rattle', 'logic.hashes', 'logic', 'checked', `lib/${target}/std.rti`, 'proofs/std.theorem'].every((name) => existsSync(join(folder, name)));
  const home = process.env.RATTLE_HOME ?? join(homedir(), '.rattle');
  const wants = 'a release of disturbing/rattle that has the recorded proofs of its library';
  if (given) return isWhole(resolve(given)) ? resolve(given) : stop(`${given} isn't ${wants}`);
  const found = existsSync(home) ? readdirSync(home).map((name) => join(home, name)).filter(isWhole) : [];
  if (found.length === 1) return found[0];
  return stop(found.length > 1 ? `${home} has several releases. Name one with --rattle:\n${found.map((folder) => `  ${folder}`).join('\n')}`
    : `a check needs ${wants}. Install one with RATTLE_PROOFS=1, or name its folder with --rattle.`);
}

// What tells two releases apart, without reading gigabytes.
function fingerprint(rattle) {
  const hash = createHash('sha256').update(readFileSync(join(rattle, 'logic.hashes')));
  if (existsSync(join(rattle, 'BUILD-INFO'))) hash.update(readFileSync(join(rattle, 'BUILD-INFO')));
  for (const name of [...filesIn(join(rattle, 'bin')).map((it) => `bin/${it}`), ...filesIn(join(rattle, 'proofs')).map((it) => `proofs/${it}`)]) {
    const { size, mtimeMs } = statSync(join(rattle, name));
    hash.update(`\n${name} ${size} ${mtimeMs}`);
  }
  return hash.digest('hex');
}

function hashFolder(hash, folder) {
  for (const name of filesIn(folder)) hash.update(`\n${name}\n`).update(createHash('sha256').update(readFileSync(join(folder, name))).digest('hex'));
  return hash;
}

function compiler(rattle, threads) {
  const logic = readFileSync(join(rattle, 'logic.hashes'), 'utf8').split('\n').filter(Boolean).map((line) => line.split(' ')[0]);
  const proving = ['--threads', threads, '--checked-logic', join(rattle, 'checked'), '--logic-hashes', join(rattle, 'logic.hashes'),
    ...logic.flatMap((name) => ['--logic', `${name}=${join(rattle, 'logic', name)}`])];
  return {
    // Runs a step in a folder. Gives whether it passed, and all that it said.
    run(step, crate, folder, output, words) {
      const parameters = [step, '--target', target, '--crate-name', crate, '--output', output,
        ...(step === 'interface' ? [] : proving), ...words];
      const ended = spawnSync(join(rattle, 'bin/rattle'), parameters, { cwd: folder, encoding: 'utf8', maxBuffer: 1 << 30 });
      if (ended.error) stop(`can't run ${join(rattle, 'bin/rattle')}: ${ended.error.message}`);
      if (ended.signal) stop(`the compiler ended with ${ended.signal} in its step \`${step}\`, so nothing is proved\n${ended.stderr}`);
      return { passed: ended.status === 0 && existsSync(join(folder, output)), said: `${ended.stdout}${ended.stderr}`.trim() };
    },
    // The options for the library's crates that a program names, and for the contracts of all.
    interfaces: ['core', 'std'].flatMap((name) => ['--interface', join(rattle, `lib/${target}/${name}.rti`), '--codegen-interface', join(rattle, `lib/${target}/${name}.rtc`)]),
    contracts: library.flatMap((name) => ['--contracts', join(rattle, `proofs/${name}.contracts`)]),
    theorems: library.map((name) => join(rattle, `proofs/${name}.theorem`)),
  };
}

const workerFiles = ['worker.rti', 'worker.rtc', 'worker.contracts', 'worker.contracts.below', 'worker.theorem'];
const ofWorker = ['--interface', 'worker.rti', '--codegen-interface', 'worker.rtc', '--contracts', 'worker.contracts'];

// Proves the `worker` crate, once for each version of it. That takes a minute and most of a gigabyte.
function proveWorker(steps, cache, key) {
  const folder = join(cache, `worker-${key}`);
  if (existsSync(folder)) return folder;
  console.error('rattle-cloudflare: proving the `worker` crate, which is needed again only when it changes');
  const work = mkdtempSync(join(cache, 'partial-'));
  try {
    cpSync(join(here, 'worker/src'), join(work, 'src'), { recursive: true });
    cpSync(join(here, 'check/serve.rs'), join(work, 'src/serve.rs'));
    const root = readFileSync(join(work, 'src/lib.rs'), 'utf8');
    const stated = root.replace(/^pub use events::\{(.*), serve\};$/m, 'pub use events::{$1}; mod serve; pub use serve::serve;');
    if (stated === root) stop("worker/src/lib.rs doesn't name `serve` as this command expects");
    rmSync(join(work, 'src/lib.rs'));
    writeFileSync(join(work, 'src/lib.rt'), marks + stated);
    mkdirSync(join(work, 'proofs'));
    writeFileSync(join(work, 'proofs/Lib.antt'), automatic);
    const step = (name, output, words) => {
      const { passed, said } = steps.run(name, 'worker', work, output, [...words, 'src/lib.rt']);
      if (!passed) stop(`the \`worker\` crate isn't proved, so nothing is\n${said}`);
    };
    step('interface', 'worker.rti', ['--codegen-output', 'worker.rtc', ...steps.interfaces]);
    step('contracts', 'worker.contracts', ['--untracked', ...steps.interfaces, ...steps.contracts]);
    step('theorem', 'worker.theorem', ['--untracked', ...steps.interfaces, ...steps.contracts, '--contracts', 'worker.contracts',
      ...Object.keys(unproved).flatMap((name) => ['--unproved-module', name]), '--antt', 'Lib.antt=proofs/Lib.antt']);
    for (const name of readdirSync(work)) if (!workerFiles.includes(name)) rmSync(join(work, name), { recursive: true });
    // Each check has links of its own, so removing the old versions disturbs none.
    for (const name of readdirSync(cache)) if (name.startsWith('worker-')) rmSync(join(cache, name), { recursive: true, force: true });
    try {
      renameSync(work, folder);
    } catch (error) {
      if (!existsSync(folder)) throw error; // Another check finished first.
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return folder;
}

// The clauses that a `.rt` file has, as they are written, to show them. No proof depends on this reading.
export function clauses(source) {
  const text = source.replace(/\/\/.*$/gm, (comment) => ' '.repeat(comment.length)), found = [];
  let name = '';
  for (const match of text.matchAll(/\bfn\s+(\w+)|#!?\[(?:total|never_panics)\]|\b(?:requires|ensures|always|panics_only_if|total_if|spec)\b[^{};]*\{/g)) {
    if (match[1]) {
      name = match[1];
      // Its attributes come before its name.
      for (const clause of found) clause.name ??= name;
      continue;
    }
    let end = match.index + match[0].length;
    if (match[0].endsWith('{')) for (let depth = 1; depth > 0 && end < text.length; end++) depth += { '{': 1, '}': -1 }[text[end]] ?? 0;
    found.push({ name: match[0].startsWith('#[') ? undefined : match[0].startsWith('#![') ? 'every function here' : name,
      line: text.slice(0, match.index).split('\n').length, clause: text.slice(match.index, end).replace(/\s+/g, ' ') });
  }
  return found;
}

const reasons = [
  [/^check_bound/, 'this index can be out of bounds'],
  [/^checked_subslice/, 'this range can be outside its slice, or cut a character of its text'],
  [/^(add|sub|mul|neg|shl|shr)\b/, 'this can overflow'],
  [/^(div|rem)\b/, 'this can divide by zero, or overflow'],
  [/^unwrap(_err)?-/, 'this `unwrap` can fail'],
  [/^expect(_err)?-/, 'this `expect` can fail'],
  [/!panic-/, 'this panics'],
  [/^returns(-clause-(\w+))?$/, (match) => (match[2] ? `the rule \`${match[2]}\` isn't proved` : "what this function `ensures` isn't proved")],
  [/-requires(-|$)/, "what this call `requires` isn't proved"],
  [/-allowed$/, 'this can panic'],
];

// The compiler's words for each goal that has no proof, in one line each.
export function goals(said, source) {
  const found = [];
  let file = '';
  for (const line of said.split('\n')) {
    const place = /^ *--> (.+):\d+:\d+$/.exec(line), goal = /^ {4}goal (\S+), line (\d+)/.exec(line);
    if (place) file = place[1];
    if (!goal) continue;
    const text = source(file)?.split('\n')[goal[2] - 1]?.trim() ?? '';
    const [pattern, reason] = reasons.find(([it]) => it.test(goal[1])) ?? [/^/, `the goal \`${goal[1]}\` isn't proved`];
    found.push(`${file}:${goal[2]}: ${typeof reason === 'string' ? reason : reason(pattern.exec(goal[1]))}${text ? `\n    ${text}` : ''}`);
  }
  return found;
}

// What a pass means. Everything that isn't proved by this run has to be in here.
function claim({ root, rules, exceptions, compilerSays, rattle, reused }) {
  const release = /^commit (\w+)/m.exec(existsSync(join(rattle, 'BUILD-INFO')) ? readFileSync(join(rattle, 'BUILD-INFO'), 'utf8') : '')?.[1]?.slice(0, 9) ?? 'of an unknown commit';
  const built = JSON.parse(readFileSync(join(here, 'toolchain.json'), 'utf8')).id;
  const list = (items) => items.map((item) => `  - ${item}`).join('\n');
  return `PROVED: ${root}${reused ? ' (nothing changed since it was proved, so no proof ran)' : ''}

What is proved, of the source code:
${list([
    'The program never panics, whatever the request is and whatever the host answers: no wrong index, no overflow, no division by zero, no `unwrap` or `expect` that fails, and no `panic!`.',
    'It has no undefined behavior.',
    'So for every function that the program calls or keeps for later, as with `.then`.',
    ...rules.map((rule) => `${rule}`),
  ])}
${exceptions.length ? `\nNOT proved, as your own contracts allow it. A function that runs after the answer can then still panic:\n${list(exceptions)}\n` : ''}
What is assumed:
${list([
    'Axioms: none. The verdict refuses a program that needs one.',
    'The host answers each `read` and `write` as Linux may: any bytes, any error, but never more bytes than were asked for. runtime/host.mjs has to keep to that, and nothing proves that it does.',
    '`serve` is a stand-in (check/serve.rs) that takes one request, calls the handler and sends the answer. The real one also chooses among kinds of events and runs what `.then` and `written` keep. That code of `worker` isn\'t proved.',
    `Rattle ${release}: its front end, its logic, AnTT, and the recorded proofs of its library, which weren't checked again here.`,
  ])}

What isn't covered:
${list([
    `The Wasm file. The build uses another version of the compiler (${built}) and an unproved backend, and then wasm-opt.`,
    'runtime/host.mjs, Wrangler and Cloudflare.',
    'Running out of stack (1 MiB, so deep recursion) or of memory, running forever, and running too long.',
    'That the answers are right, beyond the rules above. A rule after `ensures` speaks of calls that return.',
  ])}
${compilerSays ? `\nThe compiler adds:\n${compilerSays}\n` : ''}`;
}

function prove(root, options) {
  if (!existsSync(root)) stop(`${root} doesn't exist`);
  // A `.rs` file can't have contracts, so nothing in it can weaken what is claimed of `main`.
  if (!root.endsWith('.rs')) stop(`${basename(root)}: the root has to be a .rs file. Put rules in modules, as .rt files with #![dialect(Rust)]`);
  const source = dirname(root), crate = dirname(source), name = basename(root, '.rs');
  if (existsSync(join(source, `${name}.rt`))) stop(`there is both ${name}.rs and ${name}.rt`);
  const rattle = findRattle(options.rattle), steps = compiler(rattle, options.threads);

  const cache = join(process.env.RATTLE_CLOUDFLARE_CACHE ?? join(homedir(), '.cache', 'rattle-cloudflare'), 'check');
  mkdirSync(cache, { recursive: true });
  const own = createHash('sha256').update(fingerprint(rattle)).update(readFileSync(fileURLToPath(import.meta.url))).update(readFileSync(join(here, 'check/serve.rs')));
  const workerKey = hashFolder(own, join(here, 'worker/src')).digest('hex').slice(0, 32);
  const whole = createHash('sha256').update(`${workerKey}\n${name}`);
  const parts = ['specs', 'lemmas', 'proofs'].filter((part) => existsSync(join(crate, part)));
  hashFolder(whole, source);
  for (const part of parts) hashFolder(whole.update(`\n${part}/`), join(crate, part));
  const passed = join(cache, `passed-${whole.digest('hex').slice(0, 32)}`);

  const shown = join(relative(process.cwd(), source), '/').replace(/^\/$/, '');
  const contracts = filesIn(source).filter((file) => file.endsWith('.rt')).flatMap((file) => clauses(readFileSync(join(source, file), 'utf8'))
    .map(({ name: of, line, clause }) => ({ clause, text: `${shown}${file}:${line}: \`${of}\` ${clause}` })));
  const mayPanic = ({ clause }) => /^(panics_only_if|spec)\b/.test(clause);
  const result = {
    root: join(relative(process.cwd(), root)), rattle, compilerSays: '', reused: false,
    rules: contracts.filter((it) => !mayPanic(it)).map((it) => it.text), exceptions: contracts.filter(mayPanic).map((it) => it.text),
  };
  if (!options.fresh && existsSync(passed)) return { ...result, compilerSays: readFileSync(passed, 'utf8'), reused: true };

  const work = mkdtempSync(join(cache, 'partial-'));
  try {
    const worker = proveWorker(steps, cache, workerKey);
    for (const file of workerFiles) linkSync(join(worker, file), join(work, file));
    cpSync(source, join(work, 'src'), { recursive: true });
    for (const part of parts) cpSync(join(crate, part), join(work, part), { recursive: true });

    // The paths as seen from here, of the files as they are named here.
    const located = (said) => said.replaceAll(`src/${name}.rt`, `src/${name}.rs`).replace(/(-->|:::) src\//g, `$1 ${shown}`);
    const refuse = (what, said) => {
      const found = goals(said, (file) => (file.startsWith('src/') && existsSync(join(work, file)) ? readFileSync(join(work, file), 'utf8').replace(marks, '') : undefined))
        .map((line) => line.replace(`src/${name}.rt`, `src/${name}.rs`).replace(/^src\//, shown));
      const all = located(said);
      if (found.length === 0) stop(`${what}\n\n${all}`);
      stop(`this can panic, or breaks a rule, as far as the prover can tell.\n\n${found.join('\n')}\n\n${options.explain ? all : 'With --explain, this shows what the prover knows at each place, and how to answer it by hand.'}`);
    };
    const step = (what, name, output, words) => {
      const { passed: did, said } = steps.run(name, 'app', work, output, words);
      if (!did) refuse(what, said);
      return said;
    };
    // The file as it is, which refuses a contract in it.
    step("this doesn't compile.", 'interface', 'app.rti', [...steps.interfaces, ...ofWorker.slice(0, 4), `src/${name}.rs`]);
    writeFileSync(join(work, `src/${name}.rt`), marks + readFileSync(root, 'utf8').replace(/^\uFEFF/, ''));
    rmSync(join(work, `src/${name}.rs`));

    if (!existsSync(join(work, 'proofs/Lib.antt'))) {
      mkdirSync(join(work, 'proofs'), { recursive: true });
      writeFileSync(join(work, 'proofs/Lib.antt'), automatic);
    }
    const antt = (part) => filesIn(join(work, part)).filter((file) => file.endsWith('.antt'));
    const files = [
      ...antt('specs').flatMap((file) => ['--spec', `${file}=specs/${file}`]),
      ...antt('lemmas').flatMap((file) => ['--spec', `Lemmas/${file}=lemmas/${file}`]),
      ...antt('proofs').filter((file) => file === 'Impls.antt' || file.startsWith('Impls/')).flatMap((file) => ['--spec', `../proofs/${file}=proofs/${file}`]),
      ...antt('proofs').flatMap((file) => ['--antt', `${file}=proofs/${file}`]),
    ];
    step('the compiler has no proof of this.', 'theorem', 'app.theorem',
      ['--untracked', ...steps.interfaces, ...steps.contracts, ...ofWorker, ...files, `src/${name}.rt`]);
    // It links the proofs of all crates, and refuses the program if it needs anything that has none.
    const missing = `the program uses something that has no proof yet. In \`worker\`, that is:\n${Object.entries(unproved).map(([module, what]) => `  ${module}: ${what}`).join('\n')}`;
    const said = step(missing, 'verdict', 'app.mir', ['--mir', ...steps.theorems, 'worker.theorem', 'app.theorem']);
    const axioms = filesIn(work).filter((file) => file.endsWith('.axioms')).map((file) => readFileSync(join(work, file), 'utf8').trim()).filter(Boolean);
    if (axioms.length > 0) stop(`the verdict rests on axioms, which this command doesn't allow:\n${axioms.join('\n')}`);
    result.compilerSays = located(said);
    writeFileSync(join(work, 'passed'), result.compilerSays);
    renameSync(join(work, 'passed'), passed);
    return result;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Gives the exit code: 0 if all is proved, 1 if not, and 2 if it was called wrongly.
export function check(words) {
  let given;
  try {
    given = parseArgs({
      args: words,
      allowPositionals: true,
      options: {
        rattle: { type: 'string' },
        explain: { type: 'boolean', default: false },
        fresh: { type: 'boolean', default: false },
        threads: { type: 'string', default: '4' },
      },
    });
    if (given.positionals.length > 1 || !/^[1-9]\d*$/.test(given.values.threads)) throw new Error('wrong arguments');
  } catch (error) {
    console.error(`rattle-cloudflare: ${error.message}\nusage: ${usage}`);
    return 2;
  }
  const root = resolve(given.positionals[0] ?? 'src/main.rs');
  // Ctrl-C ends the compiler too. Then this removes its files before it ends.
  process.once('SIGINT', () => {});
  try {
    process.stdout.write(claim(prove(root, given.values)));
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`NOT PROVED: ${relative(process.cwd(), root)}: ${error.message}`);
    return 1;
  }
}
