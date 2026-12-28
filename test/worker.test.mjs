// Runs the built example in workerd, through Miniflare, on a port that the system picks.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/kv-json/build/', import.meta.url));
const fixture = fileURLToPath(new URL('./build/kv-json/', import.meta.url));
const at = (path) => `http://worker.test${path}`;
let worker;

function serve(build) {
  return new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    kvNamespaces: ['USERS'],
    outboundService: (request) => new Response(`from ${request.url}`, { status: 203, headers: { 'x-upstream': 'yes' } }),
  }));
}

before(async () => {
  worker = serve(build);
  await worker.ready;
});
after(() => worker?.dispose());

const get = (path, options) => worker.dispatchFetch(at(path), options);

test('reads a user from KV and answers with JSON', async () => {
  await (await worker.getKVNamespace('USERS')).put('ada', 'wrote "notes"\n');
  const reply = await get('/users/ada?x=/y');
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('content-type'), 'application/json');
  assert.deepEqual(await reply.json(), { name: 'ada', bio: 'wrote "notes"\n' });
});

test('says when a user is absent', async () => {
  const reply = await get('/users/nobody');
  assert.equal(reply.status, 404);
  assert.deepEqual(await reply.json(), { error: 'no such user' });
});

test('writes a body larger than a page to KV', async () => {
  const body = 'é'.repeat(100_000);
  const reply = await get('/users/long', { method: 'PUT', body });
  assert.equal((await reply.json()).bio, body);
  assert.equal(await (await worker.getKVNamespace('USERS')).get('long'), body);
});

test('fetches from another server', async () => {
  const reply = await get('/proxy');
  assert.equal(reply.status, 203);
  assert.equal(reply.headers.get('x-upstream'), 'yes');
  assert.equal(await reply.text(), 'from https://upstream.example/hello');
});

test('a panic is a 500, and the next request is served', async (t) => {
  assert.equal((await get('/panic')).status, 404);
  const crashing = serve(fixture);
  t.after(() => crashing.dispose());
  const reply = await crashing.dispatchFetch(at('/panic'));
  assert.equal(reply.status, 500);
  assert.equal(await reply.text(), 'Internal Server Error');
  assert.equal((await crashing.dispatchFetch(at('/nowhere'))).status, 404);
});

test('requests at the same time do not see each other', async () => {
  const names = Array.from({ length: 16 }, (_, index) => `user-${index}`);
  const replies = await Promise.all(names.map(async (name) =>
    (await get(`/users/${name}`, { method: 'PUT', body: `bio of ${name}` })).json()));
  assert.deepEqual(replies, names.map((name) => ({ name, bio: `bio of ${name}` })));
});
