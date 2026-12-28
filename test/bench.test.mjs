// Check the benchmark answers in workerd without putting timings in CI.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { workloads } from '../bench/workloads.mjs';
import { runWithin } from './within.mjs';

test('the benchmark Worker counts primes before and after processing the orders', () => exercise(false));
test('the compact heap serves the same orders between large allocations', () => exercise(true));

async function exercise(compact) {
  const build = realpathSync(mkdtempSync(join(tmpdir(), 'rattle-bench-test-')));
  const root = fileURLToPath(new URL('../', import.meta.url));
  let worker;
  try {
    const built = runWithin('the build', process.execPath, [join(root, 'bin/rattle-cloudflare.mjs'), 'build',
      join(root, 'bench/rattle/src/main.rs'), '--out', build, ...(compact ? ['--compact-heap'] : [])]);
    assert.equal(built.status, 0, built.stderr);
    const module = new WebAssembly.Module(readFileSync(join(build, 'app.wasm')));
    const [notes] = WebAssembly.Module.customSections(module, 'rattle-cloudflare');
    const metadata = JSON.parse(new TextDecoder().decode(notes));
    assert.equal(metadata.compact ?? false, compact);
    assert.equal(metadata.reusable, true);
    worker = new Miniflare(convertV4MiniflareOptions({
      modulesRoot: build,
      modules: [
        { type: 'ESModule', path: join(build, 'shim.mjs') },
        { type: 'ESModule', path: join(build, 'host.mjs') },
        { type: 'CompiledWasm', path: join(build, 'app.wasm') },
      ],
      compatibilityDate: '2026-12-17',
      cf: {},
    }));

    const { primes, json } = workloads;
    const big = '{"quantity":2,"cents":4611686018427387904}';
    const max = '{"quantity":1,"cents":9223372036854775807}';
    const one = '{"quantity":1,"cents":1}';
    const order = (items) => `{"customer":"Ada","items":[${items}]}`;
    for (const orders of [order(big), order([max, one].join(',')), [order(max), order(one)].join(',')]) {
      const bad = await worker.dispatchFetch('http://worker.test/json', {
        method: 'POST', body: `{"orders":[${orders}]}`,
      });
      assert.equal(bad.status, 400);
      assert.equal(await bad.text(), 'invalid orders');
    }
    for (const { path, body, answer } of [primes, json, primes, json]) {
      const reply = await worker.dispatchFetch(`http://worker.test${path}`, { method: body ? 'POST' : 'GET', body });
      assert.equal(reply.status, 200, path);
      if (path === json.path) assert.deepEqual(await reply.json(), JSON.parse(answer));
      else assert.equal(await reply.text(), answer);
    }
  } finally {
    await worker?.dispose();
    rmSync(build, { recursive: true, force: true });
  }
}
