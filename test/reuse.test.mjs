// An instance is used again only once it is exactly as it was when new. Runs in workerd, through Miniflare.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import binaryen from 'binaryen';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/kv-json/build/', import.meta.url));
// Notes each instance that the host makes. /inspect compares them all with a new one.
const probe = `
  const made = [], Instance = WebAssembly.Instance;
  // A module of the interim backend exports its memory, and one of our own is given it.
  const look = (one, imports) => ({ exports: one.exports, memory: one.exports.memory ?? imports.host.m });
  WebAssembly.Instance = function (module, imports) { const one = new Instance(module, imports); made.push(look(one, imports)); return one; };
  import program from './app.wasm';
  import { createWorker } from './host.mjs';
  const worker = createWorker(program);
  const globals = (one) => Object.keys(one.exports).filter((name) => name.startsWith('state:')).map((name) => one.exports[name].value);
  function sameAsNew(one) {
    const imports = {};
    for (const { module, name } of WebAssembly.Module.imports(program)) (imports[module] ??= {})[name] = () => 0n;
    const [notes] = WebAssembly.Module.customSections(program, 'rattle-cloudflare').map((bytes) => JSON.parse(new TextDecoder().decode(bytes)));
    if (notes) imports.host.m = new WebAssembly.Memory({ initial: notes.pages, maximum: 65536 });
    const fresh = look(new Instance(program, imports), imports);
    const a = new Uint8Array(fresh.memory.buffer), b = new Uint8Array(one.memory.buffer);
    return b.every((byte, at) => byte === (a[at] ?? 0)) && (notes ? notes.reusable : globals(fresh).length > 0)
      && globals(fresh).every((value, at) => value === globals(one)[at]);
  }
  export default {
    async fetch(request, env, context) {
      if (new URL(request.url).pathname === '/inspect') return Response.json(made.map(sameAsNew));
      const waits = [];
      const reply = await worker.fetch(request, env, { waitUntil: (wait) => { waits.push(wait); } });
      await Promise.all(waits);
      return reply;
    },
  };`;
let worker;

const workerWith = (script, wasm) => new Miniflare(convertV4MiniflareOptions({
  modulesRoot: build,
  modules: [
    { type: 'ESModule', path: `${build}probe.mjs`, contents: script },
    { type: 'ESModule', path: `${build}host.mjs` },
    { type: 'CompiledWasm', path: `${build}app.wasm`, contents: wasm },
  ],
  compatibilityDate: '2026-12-17',
  kvNamespaces: ['USERS'],
}));

before(async () => {
  worker = workerWith(probe, readFileSync(`${build}app.wasm`));
  await worker.ready;
});
after(() => worker?.dispose());

const say = async (path, options) => (await worker.dispatchFetch(`http://worker.test${path}`, options)).text();
const inspect = async () => JSON.parse(await say('/inspect'));

test('has an instance ready before the first event, as new', async () => {
  assert.deepEqual(await inspect(), [true]);
});

test('uses an instance again, as new, unless its program panicked or used much memory', async () => {
  await say('/users/ada', { method: 'PUT', body: 'a secret' });
  assert.deepEqual(await inspect(), [true]);
  assert.equal(await say('/users/bob'), '{"error":"no such user"}');
  assert.deepEqual(await inspect(), [true]);
  await say('/panic');
  assert.deepEqual(await inspect(), [false]);
  assert.equal(await say('/users/bob'), '{"error":"no such user"}');
  assert.deepEqual(await inspect(), [false, true]);
  await say('/users/big', { method: 'PUT', body: 'x'.repeat(5_000_000) });
  assert.deepEqual(await inspect(), [false, false]);
  assert.equal(await say('/users/bob'), '{"error":"no such user"}');
  assert.deepEqual(await inspect(), [false, false, true]);
});

// Prints, sends a request, panics if that is refused, and answers with 204. All of it before it asks for its event.
const eager = `(module
  (import "sys" "write" (func $write (param i64 i64 i64) (result i64)))
  (import "sys" "read" (func $read (param i64 i64 i64) (result i64)))
  (memory (export "memory") 1)
  (global $runs (export "state:0") (mut i64) (i64.const 0))
  (data (i32.const 0) "ran\\00\\15\\00\\00\\00\\05\\03\\00\\00\\00GET\\05\\00\\00\\00http:\\00\\00\\00\\00")
  (data (i32.const 32) "\\0c\\00\\00\\00\\01\\03\\00\\00\\00204\\00\\00\\00\\00")
  (func (export "_start")
    (global.set $runs (i64.const 1))
    (drop (call $write (i64.const 1) (i64.const 0) (i64.const 3)))
    (drop (call $write (i64.const 3) (i64.const 4) (i64.const 25)))
    (drop (call $read (i64.const 3) (i64.const 100) (i64.const 1000)))
    (if (i32.ne (i32.load8_u (i32.const 104)) (i32.const 0)) (then (unreachable)))
    (drop (call $write (i64.const 3) (i64.const 32) (i64.const 16)))
    (drop (call $read (i64.const 3) (i64.const 100) (i64.const 1000)))))`;

test('the run at the start reaches nothing outside, and its instance is dropped if it panics', async () => {
  const module = binaryen.parseText(eager), wasm = Buffer.from(module.emitBinary());
  module.dispose();
  const strict = workerWith(`
    const seen = { made: 0, printed: 0, fetched: 0 }, Instance = WebAssembly.Instance;
    WebAssembly.Instance = function (...given) { seen.made++; return new Instance(...given); };
    console.log = () => { seen.printed++; };
    globalThis.fetch = async () => { seen.fetched++; return new Response('fetched'); };
    import program from './app.wasm';
    import { createWorker } from './host.mjs';
    const worker = createWorker(program);
    export default {
      async fetch(request, env, context) {
        if (new URL(request.url).pathname === '/seen') return Response.json(seen);
        const waits = [];
        const reply = await worker.fetch(request, env, { waitUntil: (wait) => { waits.push(wait); } });
        await Promise.all(waits);
        return reply;
      },
    };`, wasm);
  try {
    const seen = async () => (await strict.dispatchFetch('http://worker.test/seen')).json();
    assert.deepEqual(await seen(), { made: 1, printed: 0, fetched: 0 });
    assert.equal((await strict.dispatchFetch('http://worker.test/')).status, 204);
    assert.deepEqual(await seen(), { made: 2, printed: 1, fetched: 1 });
    assert.equal((await strict.dispatchFetch('http://worker.test/')).status, 204);
    assert.deepEqual(await seen(), { made: 2, printed: 2, fetched: 2 });
  } finally {
    await strict.dispose();
  }
});
