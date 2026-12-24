// An instance is used again only once it is exactly as it was when new. Runs in workerd, through Miniflare.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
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

before(async () => {
  worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}probe.mjs`, contents: probe },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm`, contents: readFileSync(`${build}app.wasm`) },
    ],
    compatibilityDate: '2026-12-17',
    kvNamespaces: ['USERS'],
  }));
  await worker.ready;
});
after(() => worker?.dispose());

const say = async (path, options) => (await worker.dispatchFetch(`http://worker.test${path}`, options)).text();
const inspect = async () => JSON.parse(await say('/inspect'));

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
