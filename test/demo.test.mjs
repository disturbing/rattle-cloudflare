// Runs the demo in workerd, through Miniflare.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/demo/build/', import.meta.url));
const source = (name) => readFileSync(new URL(`../examples/demo/src/${name}`, import.meta.url), 'utf8');

// The Worker as it is built, with a way for the test to set what the object keeps.
const entry = `
import worker, { Tally as Built } from './shim.mjs';
export default worker;
let storage;
export class Tally extends Built {
  constructor(context, env) {
    super(context, env);
    storage = context.storage;
  }
  async keep(text) { await storage.put('tally', new TextEncoder().encode(text)); }
}`;

async function start(t, limit = 1000) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}test.mjs`, contents: entry },
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    durableObjects: { TALLY: { className: 'Tally', useSQLite: true } },
    ratelimits: { VISITORS: { namespace_id: '1001', simple: { limit, period: 60 } } },
    cf: { country: 'NL', colo: 'AMS', httpProtocol: '<b>HTTP/3</b>' },
  }));
  t.after(() => worker.dispose());
  await worker.ready;
  const ask = (path, { from = '192.0.2.1', ...options } = {}) =>
    worker.dispatchFetch(`http://worker.test${path}`, { ...options, headers: { 'cf-connecting-ip': from } });
  const json = async (path, options) => {
    const reply = await ask(path, options);
    return [reply.status, await reply.json()];
  };
  return { worker, ask, json };
}

test('serves the page and its files, which may load nothing from elsewhere', async (t) => {
  const { ask } = await start(t);
  for (const [path, file, type] of [['/', 'page.html', 'text/html'], ['/style.css', 'style.css', 'text/css'], ['/page.js', 'page.js', 'text/javascript']]) {
    const reply = await ask(path);
    assert.deepEqual([reply.status, reply.headers.get('content-type')], [200, `${type}; charset=utf-8`]);
    assert.match(reply.headers.get('content-security-policy'), /^default-src 'none'; script-src 'self';/);
    assert.equal(reply.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await reply.text(), source(file));
  }
  assert.equal((await ask('/', { method: 'HEAD' })).status, 200);
  assert.equal((await ask('/nothing')).status, 404);
});

test('the code on the page is the code that runs', () => {
  const [, shown] = /<code>(fn visit[^]*?)<\/code>/.exec(source('page.html'));
  assert.ok(source('main.rs').includes(shown.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')));
});

test('counts votes that come at the same time, for known choices only', async (t) => {
  const { json } = await start(t);
  assert.deepEqual(await json('/api/votes'), [200, { api: 0, app: 0, jobs: 0, fun: 0 }]);
  const replies = await Promise.all(Array.from({ length: 40 }, (_, index) => json(`/api/votes/${index % 4 ? 'fun' : 'api'}`, { method: 'POST' })));
  assert.ok(replies.every(([status]) => status === 200));
  assert.deepEqual(await json('/api/votes'), [200, { api: 10, app: 0, jobs: 0, fun: 30 }]);
  for (const choice of ['other', '', 'fun/', 'day', '%3Cb%3E']) assert.equal((await json(`/api/votes/${choice}`, { method: 'POST' }))[0], 404);
  assert.deepEqual(await json('/api/votes/fun'), [404, { error: 'no such page' }]);
});

test('takes no more votes than its budget for the day, and starts again on the next', async (t) => {
  const { worker, json } = await start(t);
  await json('/api/votes/api', { method: 'POST' });
  const namespace = await worker.getDurableObjectNamespace('TALLY');
  const keep = (value) => namespace.get(namespace.idFromName('all')).keep(JSON.stringify(value));
  const today = Math.floor(Date.now() / 86_400_000);
  await keep({ api: 9999, app: 0, jobs: 0, fun: 0, day: today, today: 9999 });
  assert.equal((await json('/api/votes/fun', { method: 'POST' }))[0], 200);
  assert.deepEqual(await json('/api/votes/fun', { method: 'POST' }), [429, { error: 'that is enough votes for today' }]);
  assert.deepEqual(await json('/api/votes'), [200, { api: 9999, app: 0, jobs: 0, fun: 1 }]);
  await keep({ api: 9999, app: 0, jobs: 0, fun: 1, day: today - 1, today: 10_000 });
  assert.deepEqual(await json('/api/votes/fun', { method: 'POST' }), [200, { api: 9999, app: 0, jobs: 0, fun: 2 }]);
});

test('counts words, and answers with JSON whatever they are', async (t) => {
  const { ask, json } = await start(t);
  const count = (text) => json(`/api/words?text=${encodeURIComponent(text)}`);
  assert.deepEqual(await count('The dog, the fox & Élan!'), [200, { characters: 24, words: 5, most: [['the', 2], ['dog', 1], ['fox', 1], ['élan', 1]] }]);
  assert.deepEqual(await count(''), [200, { characters: 0, words: 0, most: [] }]);
  const reply = await ask(`/api/words?text=${encodeURIComponent('a<script>alert("1")</script>b')}`);
  assert.equal(reply.headers.get('content-type'), 'application/json');
  assert.deepEqual((await reply.json()).most, [['a<script>alert("1")</script>b', 1]]);
  for (const bad of ['?text=%', '?text=%4', '?text=%zz', '?text=%ff', '?other=1', '']) assert.equal((await json(`/api/words${bad}`))[0], 400, bad);
  assert.equal((await json(`/api/words?text=${'a'.repeat(1995)}`))[0], 200);
  assert.equal((await json(`/api/words?text=${'a'.repeat(1996)}`))[0], 414);
});

test('tells a visitor about the request', async (t) => {
  const { json } = await start(t);
  assert.deepEqual(await json('/api/visit'), [200, { country: 'NL', dataCenter: 'AMS', protocol: '<b>HTTP/3</b>' }]);
});

test('answers a request that has a large body', async (t) => {
  const { ask } = await start(t);
  const reply = await ask('/api/votes/fun', { method: 'POST', body: new Uint8Array(20_000_000) });
  assert.equal(reply.status, 200);
  await reply.text();
});

test('limits each network, but not the page', async (t) => {
  const { ask, json } = await start(t, 3);
  const statuses = async (addresses) => {
    const found = [];
    for (const from of addresses) found.push((await json('/api/votes', { from }))[0]);
    return found;
  };
  assert.deepEqual(await statuses(['192.0.2.1', '192.0.2.1', '192.0.2.1', '192.0.2.1', '192.0.2.2']), [200, 200, 200, 429, 200]);
  // One /64, and then another.
  assert.deepEqual(await statuses(['2001:db8:0:1::1', '2001:db8:0:1:2::1', '2001:db8:0:1:a:b:c:d', '2001:db8:0:1::9', '2001:db8:0:2::1']), [200, 200, 200, 429, 200]);
  assert.deepEqual(await statuses(['2001:db8::1', '2001:db8::2', '2001:db8::3', '2001:db8::4']), [200, 200, 200, 429]);
  assert.equal((await ask('/')).status, 200);
});
