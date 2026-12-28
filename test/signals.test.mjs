// Use the actual HTTP listener so the disconnect reaches workerd without a proxy.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { within } from './within.mjs';

async function start(t) {
  const folder = mkdtempSync(join(tmpdir(), 'rattle-signals-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const files = ['shim.mjs', 'host.mjs', 'app.wasm'];
  for (const name of files) copyFileSync(new URL('../examples/events/build/' + name, import.meta.url), join(folder, name));
  const modules = files.map(name => `(name="${name}", ${name.endsWith('.wasm') ? 'wasm' : 'esModule'}=embed "${name}")`);
  writeFileSync(join(folder, 'config.capnp'), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    modules = [${modules.join(', ')}], compatibilityDate = "2026-12-17",
    durableObjectNamespaces = [(className="Counter", uniqueKey="signals-test")],
    durableObjectStorage = (inMemory=void),
    bindings = [(name="COUNTERS", durableObjectNamespace="Counter")]))],
  sockets = [(name="http", address="127.0.0.1:0", http=(), service="main")]);
`);
  const { default: binary } = createRequire(import.meta.url)('workerd');
  const server = spawn(binary, ['serve', join(folder, 'config.capnp'), '--control-fd=3'],
    { stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
  t.after(async () => { if (server.exitCode === null && server.kill('SIGKILL')) await once(server, 'exit'); });
  const port = await within(new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('exit', code => reject(new Error('workerd ended with ' + code)));
    createInterface({ input: server.stdio[3] }).on('line', line => {
      const message = JSON.parse(line);
      if (message.event === 'listen') resolve(message.port);
    });
  }), 'workerd to listen');
  const url = path => 'http://127.0.0.1:' + port + '/signals/' + path;
  const send = async (path, method = 'GET') => {
    const [status, body] = await within(fetch(url(path), { method }).then(async reply => [reply.status, await reply.text()]),
      'the answer to ' + method + ' ' + path);
    assert.equal(status, 200, body);
    return body;
  };
  async function queued(path, expected) {
    const deadline = performance.now() + 10000;
    let count;
    do {
      count = await send(path + '?waiting');
      if (count === String(expected)) return;
    } while (performance.now() < deadline);
    assert.fail('waited 10 s for ' + expected + ' waiters on ' + path + ', and there are ' + count);
  }
  return { send, queued, url };
}

test('signals wake the oldest request or all, isolated by object and topic', async t => {
  const { send, queued } = await start(t);
  const path = 'one/work';
  assert.equal(await send(path, 'POST'), 'false');
  const first = send(path);
  await queued(path, 1);
  const second = send(path);
  await queued(path, 2);
  assert.equal(await send('other/work', 'PUT'), '0');
  assert.equal(await send('one/other', 'POST'), 'false');
  assert.equal(await send(path, 'POST'), 'true');
  assert.equal(await first, 'signalled');
  await queued(path, 1);
  const third = send(path);
  await queued(path, 2);
  assert.equal(await send(path, 'PUT'), '2');
  assert.deepEqual(await Promise.all([second, third]), ['signalled', 'signalled']);
  assert.equal(await send(path, 'PUT'), '0');
});

test('a timed-out or disconnected request leaves no waiter behind', async t => {
  const { send, queued, url } = await start(t);
  const path = 'two/work';
  for (const timeout of ['bad', '30001']) {
    const response = await fetch(url(path + '?timeout_ms=' + timeout));
    assert.equal(response.status, 400);
    await response.text();
  }
  assert.equal(await send(path + '?timeout_ms=0'), 'timeout');
  assert.equal(await send(path + '?timeout_ms=1'), 'timeout');
  assert.equal(await send(path, 'POST'), 'false');

  const client = request(url(path), { agent: false });
  const closed = new Promise(resolve => client.once('close', resolve));
  client.on('error', error => assert.equal(error.code, 'ECONNRESET'));
  client.end();
  await queued(path, 1);
  const next = send(path);
  await queued(path, 2);
  client.socket.resetAndDestroy();
  await within(closed, 'the client to close');
  await queued(path, 1);
  assert.equal(await send(path, 'POST'), 'true');
  assert.equal(await next, 'signalled');
  assert.equal(await send(path, 'PUT'), '0');
});
