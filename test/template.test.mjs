// Makes a project from the template, runs `rattle-cloudflare dev` on it as `npm run dev` does, and changes its code while that runs.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openSession } from '../bin/dev.mjs';
import { native, toolchain } from '../bin/toolchain.mjs';
import { runWithin, within } from './within.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));

test('a project from the template runs, and takes changes without a restart', async (t) => {
  // Docker on macOS shares only some folders, by their real paths.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-cloudflare-'))), project = join(folder, 'my-worker');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const init = () => execFileSync(process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'init', project], { stdio: 'pipe' });
  init();
  assert.throws(init, /isn't empty/);
  for (const file of ['package.json', 'wrangler.jsonc']) assert.match(readFileSync(join(project, file), 'utf8'), /"name": "my-worker"/);
  assert.match(readFileSync(join(project, '.gitignore'), 'utf8'), /^build\/$/m);
  const skill = (agent) => readFileSync(join(project, agent, 'skills/rattle-worker/SKILL.md'), 'utf8');
  assert.match(skill('.claude'), /^---\nname: rattle-worker\n/);
  assert.equal(skill('.agents'), skill('.claude'));
  // The skill's example and the program that comes with the template have to compile.
  const example = /```rust\n([^]*?)```/.exec(skill('.claude'))[1];
  for (const [name, source] of [['example', example], ['first', readFileSync(join(project, 'src/main.rs'), 'utf8')]]) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, 'main.rs'), source);
    const built = runWithin(`the build of ${name}`, process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'build', join(folder, name, 'main.rs'), '--out', join(folder, name, 'build')]);
    assert.equal(built.status, 0, built.stderr);
  }
  copyFileSync(join(repository, 'test/live/main.rs'), join(project, 'src/main.rs'));
  const config = join(project, 'wrangler.jsonc');
  writeFileSync(config, readFileSync(config, 'utf8').replace('--out build"', '--out build --object Room"').replace('"observability"', `
    "kv_namespaces": [{ "binding": "USERS", "id": "00000000000000000000000000000000" }],
    "durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "Room" }] },
    "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }],
    "observability"`));
  // As `npm install` would, but with this repository's own version.
  const modules = join(project, 'node_modules');
  mkdirSync(join(modules, '.bin'), { recursive: true });
  symlinkSync(repository, join(modules, 'rattle-cloudflare'));
  symlinkSync(join(repository, 'bin/rattle-cloudflare.mjs'), join(modules, '.bin/rattle-cloudflare'));

  symlinkSync(join(repository, 'node_modules/wrangler'), join(modules, 'wrangler'));
  assert.equal(JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).scripts.dev, 'rattle-cloudflare dev');

  const temp = join(folder, 'tmp');
  mkdirSync(temp);
  const server = spawn(process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'dev', '--port', '0', '--inspector-port', '0', '--ip', '127.0.0.1'], {
    cwd: project,
    // A group of its own, so that everything it starts ends with it.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TMPDIR: temp, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  const ended = once(server, 'exit');
  t.after(async () => {
    try { process.kill(-server.pid, 'SIGKILL'); } catch { /* It has ended already. */ }
    await ended;
  });
  const lines = [];
  const said = () => `\n${lines.join('\n')}`;
  const url = await within(new Promise((resolve, reject) => {
    for (const stream of [server.stdout, server.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        lines.push(line);
        const ready = /Ready on (http:\/\/\S+)/.exec(line);
        if (ready) resolve(ready[1]);
      });
    }
    ended.then(() => reject(new Error(`wrangler ended:${said()}`)));
  }), 'wrangler to be ready', 180_000, said);
  // While it reloads, a request may be cut off.
  const ask = (path, body, limit) => within(fetch(new URL(path, url), body && { method: 'POST', body, headers: { connection: 'close' } }).then((reply) => reply.text()),
    `the answer to ${path}`, limit);
  const change = async (file, from, to, wanted) => {
    const path = join(project, 'src', file), started = performance.now(), end = started + 60_000;
    writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
    let now = '', cut = 'none';
    while (performance.now() < end) {
      now = await ask('/', undefined, end - performance.now()).catch(({ message }) => { cut = message; return ''; });
      if (now.includes(wanted)) {
        t.diagnostic(`${wanted}: live after ${((performance.now() - started) / 1000).toFixed(1)} s`);
        return now;
      }
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    throw new Error(`waited 60 s for ${wanted} after a change in ${file}, and the last answer was ${JSON.stringify(now)} (last error: ${cut})${said()}`);
  };
  const kept = async () => assert.deepEqual([await ask('/get'), await ask('/room')], ['in KV', 'in the object']);

  assert.equal(await ask('/'), 'one');
  await ask('/put', 'in KV');
  await ask('/room', 'in the object');
  await kept();
  await change('main.rs', '"one"', '"two"', 'two');
  await kept();

  // Code that doesn't compile: every answer has the compiler's message, and a deploy fails.
  assert.match(await change('main.rs', '"two"', 'three', "doesn't compile"), /nothing named `three` is in scope\n --> src\/main\.rs:\d+:\d+/);
  assert.match(await ask('/room'), /doesn't compile/);
  const build = runWithin('the build for a deploy', process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'build', 'src/main.rs', '--out', join(folder, 'other')],
    { cwd: project, env: { ...process.env, WRANGLER_COMMAND: 'deploy' } });
  assert.equal(build.status, 1);
  assert.match(build.stderr, /^error: nothing named `three` is in scope$/m);

  // Mended, and with a second file.
  writeFileSync(join(project, 'src/words.rs'), 'pub const WORD: &str = "four";\n');
  await change('main.rs', 'const VERSION: &str = three;', 'mod words;\n\nconst VERSION: &str = words::WORD;', 'four');
  await change('words.rs', 'four', 'five', 'five');
  await kept();
  const incremental = lines.filter((line) => line.includes('compiled what changed'));
  if (!native) {
    assert.equal(incremental.length, 0);
    return;
  }
  assert.ok(incremental.length >= 4, lines.join('\n'));

  // A cold session has the same source paths as the warm one. An ordinary build prefixes them with app/.
  const own = process.env.RATTLE_CLOUDFLARE_COMPILER;
  const cold = await openSession(own ? resolve(own) : await toolchain(), join(folder, 'cold-cache'));
  try {
    const out = join(folder, 'cold');
    const { stderr } = await within(promisify(execFile)(process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'build', '--object', 'Room', '--out', out], {
      cwd: project, env: { ...process.env, WRANGLER_COMMAND: 'dev', RATTLE_CLOUDFLARE_SESSION: cold.address }, timeout: 200_000,
    }), 'the build in a cold session', 180_000);
    assert.match(stderr, /compiled what changed/);
    assert.deepEqual(readFileSync(join(out, 'app.wasm')), readFileSync(join(project, 'build/app.wasm')));
  } finally {
    await cold.close();
  }
});
