// `rattle-cloudflare dev` with stand-ins for the compiler and for Wrangler, so that it needs neither. test/template.test.mjs has the real ones.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { describe } from '../bin/dev.mjs';
import { runWithin } from './within.mjs';

const command = fileURLToPath(new URL('../bin/rattle-cloudflare.mjs', import.meta.url));

// Does what the source says, and writes down what it was asked. A module that it makes is empty.
const compiler = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const note = (text) => appendFileSync(process.env.LOG, text + '\\n');
const empty = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const words = process.argv.slice(2);
if (!words.includes('--serve')) {
  note('whole');
  writeFileSync(words[words.indexOf('--output') + 1], empty);
} else {
  note('serve ' + process.pid);
  let running = 0;
  const answer = (it) => process.stdout.write(JSON.stringify(it) + '\\n');
  answer({ protocol: 1, ready: true });
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, sources, output, crates } = JSON.parse(line), source = readFileSync(join(sources, crates[0].root), 'utf8').trim();
    if (running++) note('two at once');
    note(source);
    if (source === 'die') process.exit(1);
    setImmediate(() => {
      running--;
      if (source === 'wrong') return answer({ id, result: 'failed', error_count: 1, errors: [{ code: 'type', text: 'no', file: 'main.rs', line: 1, column: 1, end_line: 1, end_column: 6 }] });
      if (source === 'elsewhere') return answer({ id, result: 'failed', error_count: 1, errors: [{ code: 'load', text: 'leads out', file: 'main.rs' }] });
      writeFileSync(output, empty);
      answer({ id, result: 'ok' });
    });
  });
}
`;

// Runs `dev` with a Wrangler that has this body, where build(source, out) builds as Wrangler does.
function run(t, body, { serves = true } = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rd-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const files = {
    'home/bin/rattle': serves ? compiler : `#!/bin/sh\nexit 1\n`,
    'home/library/README': '',
    'app/package.json': '{}',
    'app/node_modules/wrangler/package.json': '{}',
    'app/node_modules/wrangler/bin/wrangler.js': `
const { spawn } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
// If the test gives up on dev, this doesn't stay behind.
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 500).unref();
const build = (source, out) => new Promise((done) => {
  mkdirSync(out + '/src', { recursive: true });
  writeFileSync(out + '/src/main.rs', source);
  const child = spawn(process.execPath, [${JSON.stringify(command)}, 'build', out + '/src/main.rs', '--out', out], { env: { ...process.env, WRANGLER_COMMAND: 'dev' } });
  let said = '';
  child.stderr.on('data', (part) => { said += part; });
  child.on('close', (code) => done({ code, said }));
});
(async () => { ${body} })();
`,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), text);
  }
  chmodSync(join(folder, 'home/bin/rattle'), 0o755);
  mkdirSync(join(folder, 't'));
  const log = join(folder, 'log');
  writeFileSync(log, '');
  const ended = runWithin('`dev` and its Wrangler', process.execPath, [command, 'dev', '--port', '0'], {
    cwd: join(folder, 'app'),
    env: { ...process.env, LOG: log, TMPDIR: join(folder, 't'), RATTLE_CLOUDFLARE_COMPILER: join(folder, 'home'), RATTLE_CLOUDFLARE_CACHE: join(folder, 'cache') },
  }, 60_000);
  const noted = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  // Nothing is left of it, neither files nor the compiler.
  assert.deepEqual(readdirSync(join(folder, 't')), []);
  for (const line of noted) if (line.startsWith('serve ')) assert.throws(() => process.kill(Number(line.slice(6)), 0), { code: 'ESRCH' });
  return { ...ended, noted: noted.map((line) => line.replace(/^serve .*/, 'serve')), read: (name) => readFileSync(join(folder, 'app', name), 'utf8'), has: (name) => existsSync(join(folder, 'app', name)) };
}

test('one compiler does every build, one after the other, and ends with Wrangler', (t) => {
  const { status, stdout, stderr, noted, has } = run(t, `
    const all = [await build('one', 'a'), ...await Promise.all(['b', 'c', 'd'].map((name) => build(name, name))), await build('two', 'a')];
    console.log(JSON.stringify({ words: process.argv.slice(2), all }));
    process.exit(7);`);
  assert.equal(status, 7, stderr);
  const { words, all } = JSON.parse(stdout);
  assert.deepEqual(words, ['dev', '--port', '0']);
  for (const { code, said } of all) { assert.equal(code, 0, said); assert.match(said, /compiled what changed/); }
  assert.deepEqual([noted.slice(0, 2), noted.slice(2, 5).sort(), noted.slice(5)], [['serve', 'one'], ['b', 'c', 'd'], ['two']]);
  for (const name of ['a', 'b', 'c', 'd']) assert.ok(has(`${name}/app.wasm`));
});

test('an error in the program is the answer of the Worker, with its place', (t) => {
  const { stdout, noted, read } = run(t, "console.log(JSON.stringify(await build('wrong', 'a')));");
  assert.deepEqual(JSON.parse(stdout), { code: 0, said: 'error: no\n --> a/src/main.rs:1:1\n  |\n1 | wrong\n  | ^^^^^\n\nfound 1 error\n' });
  assert.match(read('a/shim.mjs'), /doesn't compile/);
  assert.deepEqual(noted, ['serve', 'wrong']);
});

test('what the waiting compiler can not do, a whole build does', (t) => {
  const { stdout, noted } = run(t, "console.log(JSON.stringify([await build('die', 'a'), await build('elsewhere', 'a'), await build('one', 'a')]));");
  const said = JSON.parse(stdout);
  assert.deepEqual(said.map(({ code, said: text }) => [code, text.includes('compiled what changed')]), [[0, false], [0, false], [0, true]]);
  assert.deepEqual(noted, ['serve', 'die', 'whole', 'serve', 'elsewhere', 'whole', 'one']);
});

test('a compiler that can not wait does no harm', (t) => {
  const { status, stdout, stderr } = run(t, "console.log((await build('one', 'a')).said);", { serves: false });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /the compiler ended with 1/);
});

test('errors are shown as the compiler shows them, in characters', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rattle-dev-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'main.rs'), 'a\n"é→" + three\n');
  const column = Buffer.byteLength('"é→" + ') + 1;
  const said = describe([{ text: 'no `three`', file: 'main.rs', line: 2, column, end_line: 2, end_column: column + 5 }, { text: 'all', file: null }, { text: 'gone', file: 'x.rs', line: 3, column: 4 }], 3, folder);
  assert.ok(said.includes('main.rs:2:8\n  |\n2 | "é→" + three\n  |        ^^^^^\n'), said);
  assert.match(said, /^error: all$/m);
  assert.match(said, /x\.rs:3:4\n[^]*found 3 errors\n$/);
});
