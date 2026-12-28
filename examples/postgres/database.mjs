import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// Each test process owns one disposable database on an ephemeral loopback port.
function startPostgres() {
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  const id = docker('run', '-d', '--rm', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD=local-test',
    '--tmpfs', '/var/lib/postgresql/data', 'postgres:16.11-bookworm');
  const stop = () => { docker('rm', '-f', id); };
  try {
    const deadline = performance.now() + 60_000;
    while (spawnSync('docker', ['exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0) {
      if (performance.now() > deadline) throw new Error('PostgreSQL did not become ready');
    }
    const port = docker('port', id, '5432/tcp').split(':').at(-1);
    return { connectionString: `postgres://postgres:local-test@127.0.0.1:${port}/postgres`, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

// Bundle with Wrangler so pg-cloudflare resolves its workerd socket implementation.
export function postgresWorker() {
  const dir = mkdtempSync(join(tmpdir(), 'rattle-postgres-'));
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, '../../node_modules/wrangler/bin/wrangler.js'),
      'deploy', '--dry-run', '--outdir', dir], { cwd: import.meta.dirname });
    const wasm = readdirSync(dir).find((file) => file.endsWith('.wasm'));
    const db = startPostgres();
    return {
      options: {
        modulesRoot: dir,
        modules: [{ type: 'ESModule', path: join(dir, 'index.js') }, { type: 'CompiledWasm', path: join(dir, wasm) }],
        compatibilityDate: '2026-12-17', compatibilityFlags: ['nodejs_compat'],
        hyperdrives: { HYPERDRIVE: db.connectionString },
      },
      stop() {
        try { db.stop(); } finally { rmSync(dir, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
