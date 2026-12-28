// Optional integration test. Build the Rattle example first. Docker supplies a disposable local database.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('Hyperdrive passes a parameter to PostgreSQL without mixing it into the query', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rattle-postgres-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(import.meta.dirname, '../../node_modules/wrangler/bin/wrangler.js'),
    'deploy', '--dry-run', '--outdir', dir], { cwd: import.meta.dirname });
  const wasm = readdirSync(dir).find((file) => file.endsWith('.wasm'));
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  const id = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=local-test',
    '--tmpfs', '/var/lib/postgresql/data', 'postgres:16.11-bookworm');
  t.after(() => docker('rm', '-f', id));
  const deadline = performance.now() + 60_000;
  while (spawnSync('docker', ['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0) {
    if (performance.now() > deadline) throw new Error('PostgreSQL did not become ready');
  }
  const port = docker('port', id, '5432/tcp').split(':').at(-1);
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: dir,
    modules: [{ type: 'ESModule', path: join(dir, 'index.js') }, { type: 'CompiledWasm', path: join(dir, wasm) }],
    compatibilityDate: '2026-12-17', compatibilityFlags: ['nodejs_compat'],
    hyperdrives: { HYPERDRIVE: `postgres://postgres:local-test@127.0.0.1:${port}/postgres` },
  }));
  t.after(() => worker.dispose());
  const name = "D'Arcy 🐍";
  const response = await worker.dispatchFetch('https://worker.test/lookup', { method: 'POST', body: name });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ name, answer: 42 }]);
});
