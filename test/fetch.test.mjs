// `fetch_within` in workerd, against a real server that answers only when told to. The Worker's timers are the test's:
// one runs out when the test answers `/timer`, so no test waits for a time to pass.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { within } from './within.mjs';

const build = fileURLToPath(new URL('./build/fetch/', import.meta.url));

// Stands in for setTimeout and clearTimeout. Each answer says which timers the request set, and how many it left.
const timers = `
  import worker from './shim.mjs';
  const realFetch = fetch;
  let control, delays, pending;
  globalThis.setTimeout = (callback, delay) => {
    const id = delays.push(delay), stop = new AbortController();
    pending.set(id, stop);
    realFetch(control, { signal: stop.signal }).then((reply) => reply.text())
      .then(() => { if (pending.delete(id)) callback(); }, () => {});
    return id;
  };
  globalThis.clearTimeout = (id) => { pending.get(id)?.abort(); pending.delete(id); };
  export default {
    async fetch(request, env, context) {
      control = request.headers.get('x-timer');
      delays = [];
      pending = new Map();
      const reply = await worker.fetch(request, env, context);
      const headers = new Headers(reply.headers);
      headers.set('x-timers', delays.join());
      headers.set('x-pending', String(pending.size));
      return new Response(reply.body, { status: reply.status, headers });
    },
  };`;

async function start(t) {
  // Requests that the server holds, by their path, and who waits for each to arrive.
  const held = new Map(), waiting = new Map(), paths = [];
  const arrived = (path) => within(new Promise((resolve) => {
    if (held.has(path)) resolve(held.get(path));
    else waiting.set(path, resolve);
  }), `a request to ${path}`).then((call) => { held.delete(path); return call; });
  const server = createServer((request, response) => {
    if (request.url !== '/timer') paths.push(request.url);
    const call = { response, closed: once(response, 'close') };
    const waiter = waiting.get(request.url);
    waiting.delete(request.url);
    if (waiter) waiter(call);
    else held.set(request.url, call);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}timers.mjs`, contents: timers },
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    cf: {},
  }));
  t.after(() => worker.dispose());
  const answer = async (path, limit, target) => {
    const reply = await worker.dispatchFetch('https://worker.test' + path, {
      headers: { 'x-target': target, 'x-limit': String(limit), 'x-timer': base + '/timer' },
    });
    return {
      status: reply.status, body: await reply.text(), upstream: reply.headers.get('x-upstream'),
      timers: reply.headers.get('x-timers'), pending: reply.headers.get('x-pending'),
    };
  };
  // Longer than `arrived` waits, so that what comes first is what is reported.
  const ask = (path, limit, target = base + '/target') => within(answer(path, limit, target), `the answer to ${path} with the limit ${limit}`, 90_000);
  return { ask, arrived, paths, base };
}

test('an answer in time comes through whole, and its timer is cleared', async (t) => {
  const { ask, arrived } = await start(t);
  const reply = ask('/within', 5000);
  const { response } = await arrived('/target');
  response.writeHead(203, { 'x-upstream': 'yes' }).write('first, ');
  response.end('second');
  assert.deepEqual(await reply, { status: 203, body: 'first, second', upstream: 'yes', timers: '5000', pending: '0' });
});

test('a server that sends no head runs out of time, and sees the abort', async (t) => {
  const { ask, arrived } = await start(t);
  const reply = ask('/within', 5000);
  const target = await arrived('/target');
  (await arrived('/timer')).response.end();
  assert.deepEqual(await reply, { status: 504, body: 'timed out', upstream: null, timers: '5000', pending: '0' });
  await within(target.closed, 'workerd to close the request to /target');
  assert.equal(target.response.writableFinished, false);
});

test('a server that stalls in the body runs out of time, and sees the abort', async (t) => {
  const { ask, arrived } = await start(t);
  const reply = ask('/within', 5000);
  const target = await arrived('/target');
  target.response.writeHead(200);
  await new Promise((resolve) => target.response.write('a part', resolve));
  (await arrived('/timer')).response.end();
  assert.deepEqual(await reply, { status: 504, body: 'timed out', upstream: null, timers: '5000', pending: '0' });
  await within(target.closed, 'workerd to close the request to /target');
  assert.equal(target.response.writableFinished, false);
});

test('a network error is not a timeout, and leaves no timer', async (t) => {
  const { ask, arrived } = await start(t);
  const reply = ask('/within', 5000);
  (await arrived('/target')).response.destroy();
  const { status, body, timers, pending } = await reply;
  assert.equal(status, 502);
  assert.notEqual(body, 'timed out');
  assert.deepEqual([timers, pending], ['5000', '0']);
});

test('a limit of 0 or past the timer range is refused before anything is sent', async (t) => {
  const { ask, arrived, paths } = await start(t);
  for (const limit of [0, 2147483648, 4294967295]) {
    const { status, body, timers } = await ask('/within', limit);
    assert.deepEqual([status, body, timers], [502, `a time limit is from 1 to 2147483647 milliseconds, not ${limit}`, '']);
  }
  assert.deepEqual(paths, []);
  // The ends of the range are taken.
  for (const limit of [1, 2147483647]) {
    const reply = ask('/within', limit);
    (await arrived('/target')).response.end('ok');
    assert.equal((await reply).timers, String(limit));
  }
});

test('plain fetch sets no timer, waits for the server and passes its answer on', async (t) => {
  const { ask, arrived } = await start(t);
  const reply = ask('/plain', 0);
  const { response } = await arrived('/target');
  response.writeHead(203, { 'x-upstream': 'yes' }).end('as before');
  assert.deepEqual(await reply, { status: 203, body: 'as before', upstream: 'yes', timers: '', pending: '0' });
});
