// Runs the built example in the oldest workerd that we say works, without Miniflare, which needs a newer one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { within } from './within.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const manifest = JSON.parse(read('../package.json'));
const minimum = manifest.peerDependencies.workerd.replace('>=', '');

test('every place that states the minimum workerd agrees', () => {
  assert.equal(manifest.devDependencies['workerd-minimum'], `npm:workerd@${minimum}`);
  assert.ok(read('../runtime/host.mjs').includes(`MINIMUM_WORKERD = '${minimum}'`));
  assert.ok(read('../README.md').includes(`**${minimum}**`));
});

async function minimumWorker(t, build) {
  const folder = mkdtempSync(join(tmpdir(), 'rattle-cloudflare-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const modules = ['shim.mjs', 'host.mjs', 'app.wasm'];
  for (const name of modules) copyFileSync(new URL(`${build}${name}`, import.meta.url), join(folder, name));
  const list = modules.map((name) => `(name = "${name}", ${name.endsWith('.wasm') ? 'wasm' : 'esModule'} = embed "${name}")`);
  writeFileSync(join(folder, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (modules = [${list.join(', ')}], compatibilityDate = "2025-05-21", globalOutbound = "local")),
    (name = "local", network = (allow = ["local"]))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]);
`);
  // The package's own launcher picks this machine's binary.
  const { default: binary } = createRequire(import.meta.url)('workerd-minimum');
  const server = spawn(binary, ['serve', join(folder, 'config.capnp'), '--control-fd=3'],
    { stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
  // Not SIGTERM: this release sometimes ignores it, with a Worker in plain JavaScript too. The server keeps nothing.
  t.after(async () => { if (server.exitCode === null && server.kill('SIGKILL')) await once(server, 'exit'); });
  // workerd says on descriptor 3 which port it was given, once it listens.
  const port = await within(new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`workerd ended with ${code}`)));
    createInterface({ input: server.stdio[3] }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.event === 'listen') resolve(message.port);
    });
  }), 'the minimum workerd to listen');
  return `http://127.0.0.1:${port}`;
}

test('the minimum workerd serves a request that suspends', async (t) => {
  const base = await minimumWorker(t, '../examples/kv-json/build/');
  const reply = await within(fetch(base + '/nowhere'), 'the answer to /nowhere');
  assert.deepEqual([reply.status, await reply.json()], [404, { error: 'no such page' }]);
});

// The limit runs on workerd's own timer here. The server never finishes, so only the limit can end these requests.
test('the minimum workerd aborts a request that runs out of time, before the head and in the body', async t => {
  const closed = [];
  const server = createServer((request, response) => {
    closed.push(once(response, 'close'));
    if (request.url === '/body') response.writeHead(200).write('a part');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = await minimumWorker(t, './build/fetch/');
  for (const path of ['/head', '/body']) {
    const reply = await within(fetch(base + '/within', {
      headers: { 'x-target': `http://127.0.0.1:${server.address().port}${path}`, 'x-limit': '500' },
    }), `the limit of 500 ms to end the request to ${path}`);
    assert.deepEqual([reply.status, await within(reply.text(), `the body of the answer about ${path}`)], [504, 'timed out']);
  }
  assert.equal(closed.length, 2);
  await within(Promise.all(closed), 'workerd to close both requests');
});

test('JWT encoding works across chunk boundaries on the minimum workerd', async t => {
  const base = await minimumWorker(t, './build/signing/');
  for (const length of [0, 1, 2, 3, 12289]) {
    const body = Buffer.alloc(length, 0xfb);
    const reply = await within(fetch(base + '/encode', { method: 'POST', body }), `the answer to /encode with ${length} bytes`);
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), body.toString('base64url'));
  }
});
