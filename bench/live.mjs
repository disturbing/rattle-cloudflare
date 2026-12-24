// Runs the bundles on Cloudflare, whose own figures say how much CPU time each request took. It has three steps:
//   node bench/live.mjs deploy    makes five Workers and a KV namespace, named rattle-trial-bench-*, and checks their answers
//   node bench/live.mjs load      sends each kind of request in a minute of its own, and prints the GraphQL query for the figures
//   node bench/live.mjs delete    deletes all of it
// Wrangler has to be logged in. Set CLOUDFLARE_ACCOUNT_ID if you have several accounts.
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { check, languages, value, workloads } from './workloads.mjs';

const here = fileURLToPath(new URL('.', import.meta.url)), notes = join(here, '.live.json');
const script = (name) => `rattle-trial-bench-${name}`;
const wrangler = (name, ...parameters) => {
  try {
    return execFileSync(join(here, '../node_modules/.bin/wrangler'), parameters, {
      cwd: join(here, name), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    });
  } catch (error) {
    throw new Error(`wrangler ${parameters.join(' ')}:\n${error.stdout}\n${error.stderr}`);
  }
};
const steps = { deploy, load, delete: remove };
if (!(process.argv[2] in steps)) throw new Error('say deploy, load or delete');
await steps[process.argv[2]]();

async function deploy() {
  const id = /[0-9a-f]{32}/.exec(wrangler('javascript', 'kv', 'namespace', 'create', 'rattle-trial-bench'))[0];
  const made = { id, workers: {} };
  writeFileSync(notes, JSON.stringify(made));
  wrangler('javascript', 'kv', 'key', 'put', 'value', value, '--namespace-id', id, '--remote');
  for (const name of languages) {
    const config = join(here, name, '.live.jsonc');
    writeFileSync(config, readFileSync(join(here, name, 'wrangler.jsonc'), 'utf8').replace('0'.repeat(32), id));
    try {
      const said = wrangler(name, 'deploy', '--config', '.live.jsonc');
      made.workers[name] = {
        url: /https:\/\/\S+\.workers\.dev/.exec(said)[0],
        gzip: /gzip: ([\d.]+ \w+)/.exec(said)[1],
        startup: /Startup Time: (\d+ ms)/.exec(said)?.[1],
      };
    } finally {
      rmSync(config);
    }
    writeFileSync(notes, JSON.stringify(made));
  }
  for (const name of languages) {
    const ask = ({ path, body }) => fetch(made.workers[name].url + path, { method: body ? 'POST' : 'GET', body });
    // A new Worker takes some seconds to be everywhere.
    for (let left = 60; ; left--) {
      try { await check(name, ask); break; } catch (error) { if (left === 0) throw error; await wait(1000); }
    }
  }
  console.log(JSON.stringify(made.workers, null, 1));
}

async function load() {
  const made = JSON.parse(readFileSync(notes, 'utf8')), minutes = {};
  await check('javascript', ({ path, body }) => fetch(made.workers.javascript.url + path, { method: body ? 'POST' : 'GET', body }));
  for (const [workload, { path, body, answer }] of Object.entries(workloads)) {
    const starts = Math.ceil((Date.now() + 5000) / 60_000) * 60_000;
    minutes[workload] = new Date(starts).toISOString().replace('.000', '');
    await wait(starts + 2000 - Date.now());
    const until = starts + 45_000, sent = {};
    await Promise.all(languages.flatMap((name) => Array.from({ length: 6 }, async () => {
      sent[name] ??= 0;
      while (sent[name] < 600 && Date.now() < until) {
        sent[name]++;
        const reply = await fetch(made.workers[name].url + path, { method: body ? 'POST' : 'GET', body });
        const text = await reply.text();
        if (reply.status !== 200 || (workload !== 'json' && text !== answer)) throw new Error(`${name} ${workload}: ${reply.status} ${text.slice(0, 200)}`);
      }
    })));
    console.log(workload, minutes[workload], JSON.stringify(sent));
  }
  const last = new Date(Date.parse(minutes.mandelbrot) + 60_000).toISOString().replace('.000', '');
  console.log(`{viewer{accounts(filter:{accountTag:"YOUR_ACCOUNT_ID"}){workersInvocationsAdaptive(limit:200,filter:{scriptName_in:${JSON.stringify(languages.map(script))},datetime_geq:"${minutes.hello}",datetime_lt:"${last}"}){sum{requests errors} quantiles{cpuTimeP50 cpuTimeP90} dimensions{datetimeMinute scriptName}}}}}`);
}

async function remove() {
  const { id } = JSON.parse(readFileSync(notes, 'utf8'));
  for (const name of languages) wrangler(name, 'delete', '--name', script(name), '--force');
  wrangler('javascript', 'kv', 'namespace', 'delete', '--namespace-id', id, '--skip-confirmation');
  rmSync(notes);
}
