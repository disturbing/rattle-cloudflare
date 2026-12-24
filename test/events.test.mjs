// Runs the events example in workerd, through Miniflare. Each test uses keys and names of its own.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/events/build/', import.meta.url));
let worker, seen, main;
// Answers a request only once both have come, so requests that are made one after the other never end.
const both = Promise.withResolvers(), hosts = new Set();

before(async () => {
  worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build,
    modules: [
      { type: 'ESModule', path: `${build}shim.mjs` },
      { type: 'ESModule', path: `${build}host.mjs` },
      { type: 'CompiledWasm', path: `${build}app.wasm` },
    ],
    compatibilityDate: '2026-12-17',
    kvNamespaces: ['SEEN'],
    durableObjects: { COUNTERS: { className: 'Counter', useSQLite: true } },
    queueProducers: { JOBS: { queueName: 'jobs' } },
    queueConsumers: { jobs: { maxBatchTimeout: 0 } },
    serviceBindings: { OTHER: async (request) => new Response(`other got ${request.method} ${await request.text()}`) },
    outboundService: async (request) => {
      const { host } = new URL(request.url);
      hosts.add(host);
      if (hosts.size === 2) both.resolve();
      await both.promise;
      return new Response(`${host};`);
    },
  }));
  await worker.ready;
  seen = await worker.getKVNamespace('SEEN');
  main = await worker.getWorker();
});
after(() => worker?.dispose());

const say = async (path, options) => {
  const reply = await worker.dispatchFetch(`http://worker.test${path}`, options);
  return [reply.status, await reply.text()];
};
const message = (body, attempts = 1) => ({ id: `id-${body}`, timestamp: new Date(0), attempts, body });
// Waits for a key that something in the background writes.
async function eventually(key) {
  for (const end = performance.now() + 30_000; performance.now() < end;) {
    const value = await seen.get(key);
    if (value !== null) return value;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`${key} was never written`);
}

test('a Durable Object keeps its storage, and each has its own', async () => {
  const add = { method: 'POST' };
  assert.deepEqual(await say('/counters/a', add), [200, 'a 1 1']);
  assert.deepEqual(await say('/counters/a', add), [200, 'a 2 2']);
  assert.deepEqual(await say('/counters/b'), [200, 'b 0 0']);
  assert.deepEqual(await say('/counters/a'), [200, 'a 2 2']);
});

test('a Durable Object loses no count when requests come at the same time', async () => {
  const replies = await Promise.all(Array.from({ length: 20 }, () => say('/counters/busy', { method: 'POST' })));
  const counts = replies.map(([, text]) => Number(text.split(' ')[1])).sort((a, b) => a - b);
  assert.deepEqual(counts, Array.from({ length: 20 }, (_, index) => index + 1));
});

test("a Durable Object's alarm runs its handler", async () => {
  await say('/counters/clock', { method: 'POST' });
  assert.deepEqual(await say('/counters/clock', { method: 'PUT', body: '1' }), [200, 'clock 1 1']);
  assert.equal(await eventually('alarm'), 'clock');
  assert.deepEqual(await say('/counters/clock'), [200, 'clock 0 1']);
});

test("a request has no Durable Object's storage", async () => {
  assert.deepEqual(await say('/outside'), [500, 'only a Durable Object has this storage']);
});

test('runs a cron event, and reports an error in one', async () => {
  assert.equal((await main.scheduled({ cron: '0 * * * *', scheduledTime: new Date(1234567890123) })).outcome, 'ok');
  assert.equal(await seen.get('cron'), '0 * * * * 1234567890123');
  assert.notEqual((await main.scheduled({ cron: 'bad' })).outcome, 'ok');
});

test('takes messages, and retries only the one that it asks for', async () => {
  const result = await main.queue('jobs', [message('now'), message('later'), message({ json: true })]);
  assert.equal(result.outcome, 'ok');
  assert.deepEqual(result.retryMessages.map(({ msgId }) => msgId), ['id-later']);
  assert.equal(await seen.get('job:now'), '1');
  assert.equal(await seen.get('job:later'), null);
  assert.equal(await seen.get('job:{"json":true}'), '1');
  assert.equal((await main.queue('jobs', [message('later', 2)])).retryMessages.length, 0);
  assert.equal(await seen.get('job:later'), '2');
});

test('an error in the queue handler fails the batch', async () => {
  assert.notEqual((await main.queue('jobs', [message('bad')])).outcome, 'ok');
  // What was done before it isn't sent again.
  const result = await main.queue('jobs', [message('done'), message('bad')]);
  assert.notEqual(result.outcome, 'ok');
  assert.deepEqual(result.explicitAcks, ['id-done']);
});

test('takes a message that it sent to a queue', async () => {
  assert.deepEqual(await say('/jobs', { method: 'POST', body: 'work' }), [202, 'queued']);
  assert.equal(await eventually('job:work'), '1');
});

test('calls another Worker', async () => {
  assert.deepEqual(await say('/service', { method: 'POST', body: 'hi' }), [200, 'other got POST hi']);
});

test('makes two requests at the same time', async () => {
  assert.deepEqual(await say('/both'), [200, 'one.example;two.example;']);
});
