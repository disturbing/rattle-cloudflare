// Makes a project from the template, runs `wrangler dev` on it, and changes its code while that runs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../', import.meta.url));

test('a project from the template runs, and takes a change without a restart', async (t) => {
  // Docker on macOS shares only some folders, by their real paths.
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-cloudflare-'))), project = join(folder, 'my-worker');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const init = () => execFileSync(process.execPath, [join(repository, 'bin/rattle-cloudflare.mjs'), 'init', project], { stdio: 'pipe' });
  init();
  assert.throws(init, /isn't empty/);
  for (const file of ['package.json', 'wrangler.jsonc']) assert.match(readFileSync(join(project, file), 'utf8'), /"name": "my-worker"/);
  assert.match(readFileSync(join(project, '.gitignore'), 'utf8'), /^build\/$/m);
  // As `npm install` would, but with this repository's own version.
  const modules = join(project, 'node_modules');
  mkdirSync(join(modules, '.bin'), { recursive: true });
  symlinkSync(repository, join(modules, 'rattle-cloudflare'));
  symlinkSync(join(repository, 'bin/rattle-cloudflare.mjs'), join(modules, '.bin/rattle-cloudflare'));

  const wrangler = join(repository, 'node_modules/wrangler/bin/wrangler.js');
  const server = spawn(process.execPath, [wrangler, 'dev', '--port', '0', '--inspector-port', '0', '--ip', '127.0.0.1'], {
    cwd: project,
    // A group of its own, so that everything it starts ends with it.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  });
  const ended = once(server, 'exit');
  t.after(async () => {
    try { process.kill(-server.pid, 'SIGKILL'); } catch { /* It has ended already. */ }
    await ended;
  });
  const lines = [];
  const url = await new Promise((resolve, reject) => {
    for (const stream of [server.stdout, server.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        lines.push(line);
        const ready = /Ready on (http:\/\/\S+)/.exec(line);
        if (ready) resolve(ready[1]);
      });
    }
    ended.then(() => reject(new Error(`wrangler ended:\n${lines.join('\n')}`)));
  });
  const say = async () => (await fetch(url)).text();
  assert.equal(await say(), 'Hello from Rattle!');

  const main = join(project, 'src/main.rs');
  const started = performance.now();
  writeFileSync(main, readFileSync(main, 'utf8').replace('Hello from Rattle!', 'Changed'));
  let now;
  for (const end = started + 90_000; performance.now() < end;) {
    // While it reloads, a request may be cut off.
    now = await say().catch(() => null);
    if (now === 'Changed') break;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  assert.equal(now, 'Changed', lines.join('\n'));
  t.diagnostic(`the change was live after ${((performance.now() - started) / 1000).toFixed(1)} s`);
});
