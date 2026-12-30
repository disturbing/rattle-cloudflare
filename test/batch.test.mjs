// `ObjectContext::batch` in workerd. Each test has an object, and so a database, of its own.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('./build/batch/', import.meta.url));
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
    durableObjects: { TABLES: { className: 'Tables', useSQLite: true } },
  }));
  await worker.ready;
});
after(() => worker?.dispose());

const say = async (name, method = 'GET', lines = undefined) => {
  const reply = await worker.dispatchFetch(`http://worker.test/${name}`, { method, body: lines?.join('\n') });
  return [reply.status, await reply.text()];
};
const steps = ['CREATE TABLE steps (number INTEGER PRIMARY KEY)'];
const second = ['INSERT INTO steps VALUES (?)|2', 'CREATE TABLE notes (body TEXT)', "INSERT INTO notes VALUES ('a'), ('b')"];

test('a batch runs every statement, with its values', async () => {
  assert.deepEqual(await say('all', 'POST', steps), [200, 'done']);
  assert.deepEqual(await say('all', 'POST', second), [200, 'done']);
  assert.deepEqual(await say('all'), [200, 'notes 2, steps 1']);
  assert.deepEqual(await say('all', 'POST', []), [200, 'done'], 'nothing to do');
});

test('a statement that fails undoes those before it, and the same batch runs once it is mended', async () => {
  await say('half', 'POST', steps);
  const [status, why] = await say('half', 'POST', [...second, 'CREATE TABLE steps (again INTEGER)']);
  assert.equal(status, 500);
  assert.match(why, /table steps already exists/);
  assert.deepEqual(await say('half'), [200, 'steps 0']);
  assert.deepEqual(await say('half', 'POST', second), [200, 'done']);
  assert.deepEqual(await say('half'), [200, 'notes 2, steps 1']);
});

test('several statements in one sql call have no such protection', async () => {
  assert.equal((await say('apart', 'PUT', ['CREATE TABLE one (a);', 'CREATE TABLE one (a);']))[0], 500);
  assert.deepEqual(await say('apart'), [200, 'one 0']);
});

test('an integer that would be rounded is refused before anything runs', async () => {
  await say('value', 'POST', steps);
  const [status, why] = await say('value', 'POST', ['DROP TABLE steps', 'SELECT ?|9223372036854775807']);
  assert.equal(status, 500);
  assert.match(why, /exactly/);
  assert.deepEqual(await say('value'), [200, 'steps 0']);
});

test('of requests at the same time one runs the step, and the others change nothing', async () => {
  await say('race', 'POST', steps);
  const said = await Promise.all(Array.from({ length: 10 }, () => say('race', 'POST', second)));
  assert.equal(said.filter(([status]) => status === 200).length, 1);
  for (const [status, why] of said) if (status !== 200) assert.match(why, /UNIQUE constraint failed: steps\.number/);
  assert.deepEqual(await say('race'), [200, 'notes 2, steps 1']);
});
