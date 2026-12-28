import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url));

// Wait for this deployment to be reachable without starting any probes. Never retry the POST.
async function sample(url, token, request) {
  const options = { redirect: 'error', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } };
  const deadline = AbortSignal.timeout(45_000);
  for (let attempts = 0; attempts < 80 && !deadline.aborted; attempts++) {
    const ready = await fetch(url, { ...options, signal: deadline }).catch(() => null);
    if (ready?.status === 204) {
      const response = await fetch(url, {
        ...options, method: 'POST', body: JSON.stringify(request), signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(`Hosted probes failed (HTTP ${response.status}).`);
      return response.json();
    }
    await ready?.body?.cancel();
  }
  throw new Error('The temporary Worker never became ready.');
}

export async function hosted(request) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/i.test(account ?? '')) throw new Error('Set CLOUDFLARE_ACCOUNT_ID to the target account.');
  const name = 'rattle-observe-' + randomBytes(12).toString('hex');
  const flow = name + '-flow', db = name + '-db';
  const token = randomBytes(32).toString('hex');
  const dir = mkdtempSync(join(tmpdir(), 'rattle-observe-'));
  const config = join(dir, 'wrangler.json');
  const secrets = join(dir, 'secrets.json');
  const cleanup = [];
  console.error(`Temporary Worker ${name}, Workflow ${flow}, D1 ${db}`);
  function wrangler(...args) {
    const run = spawnSync(process.execPath, [cli, ...args, '--config', config], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(dir, 'logs') },
    });
    if (run.status !== 0) {
      // Never forward raw CLI output, which can include configuration or secrets.
      const code = /\[code: (\d+)\]/.exec(run.stderr + run.stdout)?.[1];
      throw new Error(`wrangler ${args.join(' ')} failed${code ? ' with code ' + code : ''}.`);
    }
    return run.stdout;
  }

  try {
    writeFileSync(config, JSON.stringify({
      name, account_id: account, main: fileURLToPath(new URL('worker.mjs', import.meta.url)),
      compatibility_date: '2026-12-17', workers_dev: true, preview_urls: false,
      workflows: [{ name: flow, binding: 'FLOW', class_name: 'AssumptionWorkflow' }],
    }));
    writeFileSync(secrets, JSON.stringify({ TOKEN: token }), { mode: 0o600 });
    // Register cleanup before each call. A local error can follow a successful API write.
    cleanup.unshift(['d1', 'delete', db, '-y']);
    wrangler('d1', 'create', db, '--binding', 'DB');
    cleanup.unshift(['workflows', 'delete', flow], ['delete', name, '--force']);
    const output = wrangler('deploy', '--secrets-file', secrets);
    const url = new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev\\b`).exec(output)?.[0];
    if (!url) throw new Error('Wrangler did not report a workers.dev address for this deployment.');
    return await sample(url, token, request);
  } finally {
    const failed = [];
    for (const args of cleanup) {
      try { wrangler(...args); }
      catch (error) { failed.push(error.message); }
    }
    rmSync(dir, { recursive: true, force: true });
    if (failed.length) throw new Error(`Verify cleanup in the selected account. ${failed.join(' ')}`);
    console.error('Temporary Cloudflare resources removed.');
  }
}
