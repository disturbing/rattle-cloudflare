// Runs each bundle in workerd on this computer and measures the CPU time that the server uses for a request. CPU time, not requests
// a second: that depends on what else the computer does. The languages take turns, so that a busy moment falls on all of them.
// node bench/run.mjs [--rounds N] [--startup] [--save FILE] [LANGUAGE]...
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { createRequire } from 'node:module';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { check, languages, value, workloads } from './workloads.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { rounds: { type: 'string', default: '7' }, startup: { type: 'boolean' }, save: { type: 'string' } } });
const here = fileURLToPath(new URL('.', import.meta.url)), names = positionals.length > 0 ? positionals : languages;
const { default: workerd } = createRequire(import.meta.url)('workerd');
const SAMPLE = 0.5; // Seconds of CPU for a sample. The clock counts hundredths.
const folder = mkdtempSync(join(tmpdir(), 'rattle-bench-')), servers = {};

function cpuSeconds(pid) {
  if (process.platform === 'linux') {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return (Number(fields[11]) + Number(fields[12])) / 100;
  }
  return execFileSync('ps', ['-o', 'time=', '-p', pid], { encoding: 'utf8' }).trim().split(':').reduce((all, part) => all * 60 + Number(part), 0);
}

// The files that Wrangler uploads, the main module first.
const bundle = (name) => readdirSync(join(here, name, 'dist'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && !/^README\.md$|\.map$/.test(entry.name))
  .map((entry) => relative(join(here, name, 'dist'), join(entry.parentPath, entry.name)))
  .sort((a, b) => a.includes('/') - b.includes('/') || a.endsWith('.wasm') - b.endsWith('.wasm') || (a < b ? -1 : 1));

async function start(name) {
  const modules = bundle(name).map((file, index) => {
    copyFileSync(join(here, name, 'dist', file), join(folder, `${name}-${index}`));
    const kind = file.endsWith('.wasm') ? 'wasm' : file.endsWith('.py') ? 'pythonModule' : file.endsWith('.js') ? 'esModule' : 'data';
    return `(name = "${file}", ${kind} = embed "${name}-${index}")`;
  });
  const config = join(folder, `${name}.capnp`);
  // KV is a stand-in that answers at once, so that `kv` measures the call and not a database.
  writeFileSync(config, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (modules = [${modules.join(', ')}], compatibilityDate = "2026-12-17",
      compatibilityFlags = [${name === 'python' ? '"python_workers"' : ''}], bindings = [(name = "BENCH", kvNamespace = "kv")])),
    (name = "kv", worker = (compatibilityDate = "2026-12-17", modules = [(name = "kv.js", esModule =
      "const value = '${value}'; export default { fetch: () => new Response(value) };")])),
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true)))],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]);
`);
  const cache = join(here, '.cache');
  mkdirSync(cache, { recursive: true });
  const server = spawn(workerd, ['serve', config, '--experimental', '--control-fd=3', ...(name === 'python' ? [`--pyodide-bundle-disk-cache-dir=${cache}`] : [])],
    { stdio: ['ignore', 'inherit', 'inherit', 'pipe'] });
  const port = await new Promise((resolve, reject) => {
    server.once('exit', (code) => reject(new Error(`${name}: workerd ended with ${code}`)));
    createInterface({ input: server.stdio[3] }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.event === 'listen') resolve(message.port);
    });
  });
  servers[name] = { server, port, agent: new Agent({ keepAlive: true, maxSockets: 4 }) };
}

const send = ({ port, agent }, { path, body, answer }) => new Promise((resolve, reject) => {
  request({ host: '127.0.0.1', port, agent, path, method: body ? 'POST' : 'GET' }, (reply) => {
    let size = 0;
    reply.on('data', (part) => { size += part.length; });
    reply.on('end', () => (reply.statusCode === 200 && (path === '/json' || size === answer.length) ? resolve() : reject(new Error(`${path}: ${reply.statusCode}, ${size} bytes`))));
    reply.on('error', reject);
  }).on('error', reject).end(body);
});
// Sends `count` requests, 4 at a time, and gives the seconds of CPU that they took the server.
async function sample(target, workload, count) {
  const before = cpuSeconds(target.server.pid);
  let left = count;
  await Promise.all([1, 2, 3, 4].map(async () => { while (left-- > 0) await send(target, workload); }));
  return cpuSeconds(target.server.pid) - before;
}

const median = (all) => all.toSorted((a, b) => a - b)[all.length >> 1];
const load = loadavg()[0], samples = {}, counts = {};
// The servers would go on without this program if a signal ended it.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGALRM']) process.once(signal, () => { for (const { server } of Object.values(servers)) server.kill('SIGKILL'); process.exit(1); });
const firstHelloMs = Object.fromEntries(names.map((name) => [name, []]));
try {
  // Each sample starts a new server. Include compilation and the first correct response.
  for (let round = 0; values.startup && round < Number(values.rounds); round++) {
    for (const name of (round % 2 ? names.toReversed() : names)) {
      await start(name);
      const { port, server, agent } = servers[name];
      const response = await fetch(`http://127.0.0.1:${port}/hello`);
      if (response.status !== 200 || await response.text() !== workloads.hello.answer) throw new Error(`${name} failed the startup request`);
      firstHelloMs[name].push(Math.round(cpuSeconds(server.pid) * 1000));
      agent.destroy();
      server.kill('SIGKILL');
      await once(server, 'exit');
      delete servers[name];
    }
  }
  if (values.startup) console.log('CPU through the first /hello (ms)', firstHelloMs);
  for (const name of names) {
    await start(name);
    await check(name, ({ path, body }) => fetch(`http://127.0.0.1:${servers[name].port}${path}`, { method: body ? 'POST' : 'GET', body }));
  }
  console.error('All of them give the same answers.');
  for (const [workload, wanted] of Object.entries(workloads)) {
    samples[workload] = Object.fromEntries(names.map((name) => [name, []]));
    // Finds how many requests make a sample. This also warms the server up, so that V8 has optimized the code.
    counts[workload] = {};
    for (const name of names) {
      let count = 4, used = 0;
      while ((used = await sample(servers[name], wanted, count)) < SAMPLE) count = Math.ceil(count * Math.min(8, (1.2 * SAMPLE) / Math.max(used, 0.01)));
      counts[workload][name] = count;
    }
    for (let round = 0; round < Number(values.rounds); round++) {
      for (const name of (round % 2 ? names.toReversed() : names)) samples[workload][name].push(await sample(servers[name], wanted, counts[workload][name]) / counts[workload][name] * 1e6);
    }
  }
} finally {
  for (const { server, agent } of Object.values(servers)) { agent.destroy(); if (server.exitCode === null) { server.kill('SIGKILL'); await once(server, 'exit'); } }
  rmSync(folder, { recursive: true, force: true });
}

const sizes = Object.fromEntries(names.map((name) => {
  const files = bundle(name).map((file) => join(here, name, 'dist', file));
  return [name, { bytes: files.reduce((all, file) => all + statSync(file).size, 0), gzip: files.reduce((all, file) => all + gzipSync(readFileSync(file)).length, 0) }];
}));
const result = {
  what: 'microseconds of server CPU time for a request, in workerd on one computer',
  date: new Date().toISOString().slice(0, 10), cpu: cpus()[0].model, cores: cpus().length, system: process.platform,
  workerd: createRequire(import.meta.url)('workerd/package.json').version, load: [load, loadavg()[0]].map((n) => Number(n.toFixed(1))),
  ...(values.startup ? { firstHelloMs } : {}),
  sizes, requestsInASample: counts, samples: JSON.parse(JSON.stringify(samples, (_, n) => (typeof n === 'number' ? Number(n.toFixed(2)) : n))),
};
if (values.save) writeFileSync(values.save, `${JSON.stringify(result, null, 1)}\n`);
console.log(`| µs of CPU | ${Object.keys(workloads).join(' | ')} | gzip |\n|---|${'--:|'.repeat(Object.keys(workloads).length + 1)}`);
for (const name of names) {
  const cells = Object.keys(workloads).map((workload) => { const all = samples[workload][name]; return `${median(all).toFixed(0)} (${Math.min(...all).toFixed(0)}–${Math.max(...all).toFixed(0)})`; });
  console.log(`| ${name} | ${cells.join(' | ')} | ${(sizes[name].gzip / 1024).toFixed(1)} KiB |`);
}
