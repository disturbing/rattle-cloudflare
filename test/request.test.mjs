import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/kv-json/build/', import.meta.url));

function example(t, outboundService = () => new Response('unexpected fetch', { status: 500 })) {
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      // Miniflare sends dispatchFetch's cf override in a header, which can't carry arbitrary
      // Unicode and adds fallback location data. Construct the exact fixture inside workerd.
      { type: 'ESModule', path: `${build}fixture.mjs`, contents: `
        import worker from './shim.mjs';
        export default {
          async fetch(request, env, context) {
            if (request.method === 'POST') {
              const { cf } = await request.json();
              request = new Request(request.url, { headers: request.headers, cf });
            }
            return worker.fetch(request, env, context);
          }
        };` },
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    cf: {},
    outboundService,
  }));
  t.after(() => worker.dispose());
  return (path, init) => worker.dispatchFetch('https://worker.test' + path, init);
}

test('request_cf reads only the current request’s string metadata, never a client header', async t => {
  const get = example(t);
  const location = async (cf, headers) => {
    const reply = await get('/location', { method: 'POST', headers, body: JSON.stringify({ cf }) });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const places = [{ country: 'CA', city: 'Montréal' }, { country: 'JP', city: '東京' }];
  assert.deepEqual(await Promise.all(places.map(cf => location(cf))), places);
  assert.deepEqual(await location({ country: 'CA', city: null }), { country: 'CA', city: null });
  assert.deepEqual(await location({ country: 123 }), { country: null, city: null });
  assert.deepEqual(await location(undefined, { 'cf-ipcountry': 'FR', city: 'Paris' }), { country: null, city: null });
});

test('fetch_manual returns the first redirect, while fetch follows it', async t => {
  const start = 'https://upstream.example/hello', next = 'https://upstream.example/welcome';
  const calls = [];
  const get = example(t, request => {
    calls.push(request.url);
    if (request.url === start) return new Response('redirecting', { status: 302, headers: { location: next } });
    return new Response('welcome');
  });
  // Disable redirects for the test client too, so it sees the Worker’s own 302.
  const manual = await get('/redirect', { redirect: 'manual' });
  assert.equal(manual.status, 302);
  assert.equal(manual.headers.get('location'), next);
  assert.equal(await manual.text(), 'redirecting');
  assert.deepEqual(calls, [start]);

  const followed = await get('/proxy', { redirect: 'manual' });
  assert.equal(followed.status, 200);
  assert.equal(await followed.text(), 'welcome');
  assert.deepEqual(calls, [start, start, next]);
});
