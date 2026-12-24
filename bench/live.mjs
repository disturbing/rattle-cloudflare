// Runs the bundles on Cloudflare, whose own figures say how much CPU time each request took. It has three steps:
//   node bench/live.mjs deploy    makes five Workers and a KV namespace, named rattle-trial-bench-*, and checks their answers
//   node bench/live.mjs load      sends the requests, and writes the CPU time of each, from Wrangler's log, to results/live.json
//   node bench/live.mjs delete    deletes all of it
// Wrangler has to be logged in. Set CLOUDFLARE_ACCOUNT_ID if you have several accounts.
import { execFileSync, spawn } from 'node:child_process';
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
  // A new namespace can take minutes to be there for this.
  for (let left = 60; ; left--) {
    try { wrangler('javascript', 'kv', 'key', 'put', 'value', value, '--namespace-id', id, '--remote'); break; } catch (error) { if (left === 0) throw error; await wait(3000); }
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

// Wrangler's log has the CPU time of each request, in whole milliseconds.
async function listen(name, seen) {
  const tail = spawn(join(here, '../node_modules/.bin/wrangler'), ['tail', script(name), '--format', 'json'], {
    cwd: join(here, name), detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
  });
  let rest = '';
  tail.stdout.setEncoding('utf8').on('data', (part) => {
    rest += part;
    // Each event is an object over many lines, which ends with a brace of its own.
    for (let end; (end = rest.indexOf('\n}\n')) >= 0; rest = rest.slice(end + 3)) {
      const { cpuTime, outcome, event } = JSON.parse(rest.slice(rest.indexOf('{'), end + 2)), { pathname } = new URL(event.request.url);
      if (pathname === '/ready') seen.ready = true;
      else (seen[pathname.slice(1)] ??= []).push(outcome === 'ok' ? cpuTime : outcome);
    }
  });
  return () => { try { process.kill(-tail.pid, 'SIGKILL'); } catch { /* It has ended already. */ } };
}

async function load() {
  const made = JSON.parse(readFileSync(notes, 'utf8')), seen = Object.fromEntries(languages.map((name) => [name, {}]));
  const ask = async (name, { path, body }) => {
    const reply = await fetch(made.workers[name].url + path, { method: body ? 'POST' : 'GET', body });
    return { status: reply.status, text: await reply.text() };
  };
  const stops = [];
  try {
    for (const name of languages) stops.push(await listen(name, seen[name]));
    // The log starts some seconds later, so ask until it shows something.
    await Promise.all(languages.map(async (name) => {
      for (let left = 60; !seen[name].ready; left--) {
        if (left === 0) throw new Error(`no log from ${name}`);
        await ask(name, { path: '/ready' });
        await wait(1000);
      }
    }));
    await check('javascript', ({ path, body }) => fetch(made.workers.javascript.url + path, { method: body ? 'POST' : 'GET', body }));
    for (const [workload, wanted] of Object.entries(workloads)) {
      // The log leaves requests out, more of them the faster they come. So this goes on until it has shown enough.
      const until = Date.now() + 45_000;
      await Promise.all(languages.flatMap((name) => {
        return Array.from({ length: 3 }, async () => {
          while ((seen[name][workload]?.length ?? 0) < 100 && Date.now() < until) {
            const { status, text } = await ask(name, wanted);
            if (status !== 200 || (workload !== 'json' && text !== wanted.answer)) throw new Error(`${name} ${workload}: ${status} ${text.slice(0, 200)}`);
          }
        });
      }));
    }
    await wait(5000); // The last events are still on their way.
  } finally {
    for (const stop of stops) stop();
  }
  const samples = Object.fromEntries(Object.keys(workloads).map((workload) => [workload, Object.fromEntries(languages.map((name) => [name, seen[name][workload] ?? []]))]));
  writeFileSync(join(here, 'results/live.json'), `${JSON.stringify({
    what: 'milliseconds of CPU time that Cloudflare recorded for each request, in whole numbers', date: new Date().toISOString().slice(0, 10),
    workers: Object.fromEntries(languages.map((name) => [name, { gzip: made.workers[name].gzip, startup: made.workers[name].startup }])), samples,
  }, (_, value) => (Array.isArray(value) ? value.join(' ') : value), 1)}\n`);
  const at = (all, part) => all.toSorted((a, b) => a - b)[Math.min(all.length - 1, Math.floor(all.length * part))];
  console.log('median, 90th percentile (requests seen)');
  for (const name of languages) {
    console.log(name, Object.keys(workloads).map((workload) => { const all = samples[workload][name]; return `${workload} ${at(all, 0.5)}, ${at(all, 0.9)} (${all.length})`; }).join(' | '));
  }
}

async function remove() {
  const { id, workers } = JSON.parse(readFileSync(notes, 'utf8'));
  for (const name of Object.keys(workers)) wrangler(name, 'delete', '--name', script(name), '--force');
  wrangler('javascript', 'kv', 'namespace', 'delete', '--namespace-id', id, '--skip-confirmation');
  rmSync(notes);
}
