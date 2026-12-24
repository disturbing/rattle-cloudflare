// Runs the storage example in workerd, through Miniflare. Each test uses keys and names of its own.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/storage/build/', import.meta.url));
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
    bindings: { GREETING: 'héllo', EMPTY: '', LIMITS: { most: 3 } },
    r2Buckets: ['FILES'],
    d1Databases: ['DB'],
  }));
  await worker.ready;
  await (await worker.getD1Database('DB')).exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
});
after(() => worker?.dispose());

const ask = async (path, options) => {
  const reply = await worker.dispatchFetch(`http://worker.test${path}`, options);
  return { status: reply.status, type: reply.headers.get('content-type'), body: Buffer.from(await reply.arrayBuffer()) };
};
const say = async (path, options) => {
  const { status, body } = await ask(path, options);
  return [status, body.toString()];
};

test('reads variables', async () => {
  assert.deepEqual(await say('/variables/GREETING'), [200, 'héllo']);
  assert.deepEqual(await say('/variables/EMPTY'), [200, '']);
  assert.deepEqual(await say('/variables/LIMITS'), [200, '{"most":3}']);
  assert.deepEqual(await say('/variables/MISSING'), [404, 'not set']);
  assert.deepEqual(await say('/variables/toString'), [404, 'not set']);
  assert.deepEqual(await say('/variables/DB'), [500, 'DB is a binding, not a variable']);
});

test('stores, reads and deletes an R2 object', async () => {
  const body = Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256));
  assert.deepEqual(await say('/files/picture', { method: 'PUT', body, headers: { 'content-type': 'image/x-test' } }), [201, 'stored']);
  assert.deepEqual(await ask('/files/picture'), { status: 200, type: 'image/x-test', body });
  assert.deepEqual(await say('/files/picture', { method: 'DELETE' }), [200, 'deleted']);
  assert.deepEqual(await say('/files/picture'), [404, 'no such file']);
});

test('binds values in D1, so SQL in one is only text', async () => {
  const note = "'); DROP TABLE notes; --";
  assert.deepEqual(await say('/notes'), [200, 'id,body']);
  assert.deepEqual(await say('/notes', { method: 'POST', body: note }), [201, '1']);
  assert.deepEqual(await say('/notes', { method: 'POST', body: 'two' }), [201, '1']);
  assert.deepEqual(await say('/notes'), [200, `id,body\n1,${note}\n2,two`]);
});

test('every kind of D1 value comes back as it was sent', async () => {
  assert.deepEqual(await say('/values'), [200, 'same']);
});

test('refuses an integer that D1 would change', async () => {
  assert.deepEqual(await say('/too-large'), [500, "D1 can't hold the integer 9223372036854775807 exactly"]);
});
