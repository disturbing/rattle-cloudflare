// Runs the chat example in workerd, through Miniflare. Each test has a room of its own.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { within } from './within.mjs';

const build = fileURLToPath(new URL('../examples/chat/build/', import.meta.url));
const gate = Promise.withResolvers(), logged = Promise.withResolvers();
let worker;

before(async () => {
  worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    durableObjects: { ROOMS: { className: 'Room', useSQLite: true } },
    // Holds the work after a response until the test has that response.
    outboundService: async (request) => {
      await gate.promise;
      logged.resolve(await request.text());
      return new Response('');
    },
  }));
  await worker.ready;
});
after(() => worker?.dispose());

async function enter(room, name) {
  const reply = await worker.dispatchFetch(`http://worker.test/rooms/${room}/${name}`, { headers: { upgrade: 'websocket' } });
  assert.equal(reply.status, 101);
  const socket = reply.webSocket, messages = [], waiting = [];
  const closed = new Promise((resolve) => {
    socket.addEventListener('close', ({ code, reason }) => resolve([code, reason]));
  });
  socket.addEventListener('message', ({ data }) => {
    if (waiting.length > 0) waiting.shift()(data);
    else messages.push(data);
  });
  socket.accept();
  const next = () => within(messages.length > 0 ? messages.shift() : new Promise((resolve) => { waiting.push(resolve); }), `a message to ${name} in ${room}`);
  return { socket, next, closed: () => within(closed, `the WebSocket of ${name} in ${room} to close`) };
}

test('everyone in a room gets what is said there, and no one else does', async () => {
  const ada = await enter('one', 'ada');
  assert.equal(await ada.next(), 'ada enters one');
  const bob = await enter('one', 'bob');
  assert.equal(await ada.next(), 'bob enters one');
  assert.equal(await bob.next(), 'bob enters one');
  const eve = await enter('two', 'eve');
  assert.equal(await eve.next(), 'eve enters two');
  bob.socket.send('héllo');
  assert.equal(await ada.next(), 'bob: héllo');
  assert.equal(await bob.next(), 'bob: héllo');
  eve.socket.send('alone');
  assert.equal(await eve.next(), 'eve: alone');
});

test('the Worker closes a WebSocket', async () => {
  const ada = await enter('closing', 'ada');
  ada.socket.send('/leave');
  assert.deepEqual(await ada.closed(), [3000, 'bye']);
});

test('the others are told when a client closes its own', async () => {
  const ada = await enter('leaving', 'ada');
  assert.equal(await ada.next(), 'ada enters leaving');
  const bob = await enter('leaving', 'bob');
  assert.equal(await ada.next(), 'bob enters leaving');
  bob.socket.close(4001, 'gone');
  assert.equal(await ada.next(), 'bob leaves (4001)');
  ada.socket.send('quiet');
  assert.equal(await ada.next(), 'ada: quiet');
});

test('carries bytes', async () => {
  const ada = await enter('bytes', 'ada');
  await ada.next();
  ada.socket.send(new Uint8Array([0, 255, 128]));
  assert.deepEqual([...new Uint8Array(await ada.next())], [0, 255, 128]);
});

test('refuses a request that is not for a WebSocket', async () => {
  const reply = await worker.dispatchFetch('http://worker.test/rooms/one/ada');
  assert.deepEqual([reply.status, await reply.text()], [426, 'this needs a WebSocket']);
});

test('responds before the work that comes after', async () => {
  const reply = await worker.dispatchFetch('http://worker.test/later', { method: 'POST', body: 'note' });
  assert.deepEqual([reply.status, await reply.text()], [202, 'accepted']);
  gate.resolve();
  assert.equal(await within(logged.promise, 'the work after the response'), 'note');
});
