import { env, exports } from 'cloudflare:workers';
import {
  createExecutionContext, createMessageBatch, createScheduledController, evictDurableObject,
  getQueueResult, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext,
} from 'cloudflare:test';
import { expect, test, vi } from 'vitest';
import worker from '../../../examples/events/build/shim.mjs';

async function request(path, init, status = 200) {
  const response = await exports.default.fetch('https://events.test' + path, init);
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return text;
}

test('concurrent increments and their SQLite log survive eviction, isolated per counter', async () => {
  const replies = await Promise.all(Array.from({ length: 8 }, () => request('/counters/busy', { method: 'POST' })));
  const counts = Array.from({ length: 8 }, (_, i) => i + 1);
  expect(replies.sort()).toEqual(counts.map(n => `busy ${n} ${n}`));
  const stub = env.COUNTERS.getByName('busy');
  await evictDurableObject(stub);
  expect(await request('/counters/busy')).toBe('busy 8 8');
  const rows = await runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec('SELECT count, method FROM log ORDER BY rowid').toArray());
  expect(rows).toEqual(counts.map(count => ({ count, method: 'POST' })));
  expect(await request('/counters/quiet')).toBe('quiet 0 0');
  expect(await request('/outside', {}, 500)).toBe('only a Durable Object has this storage');
});

test('an alarm resets the count exactly once, leaves the SQL log and writes to KV', async () => {
  const stub = env.COUNTERS.getByName('clock');
  await request('/counters/clock', { method: 'POST' });
  const alarm = Date.UTC(2100, 0, 1);
  expect(await request('/counters/clock', { method: 'PUT', body: String(alarm) })).toBe('clock 1 1');
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(alarm);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await runDurableObjectAlarm(stub)).toBe(false);
  expect(await env.SEEN.get('alarm')).toBe('clock');
  expect(await request('/counters/clock')).toBe('clock 0 1');
});

test('long polls wake in order within one object and topic', async () => {
  const topic = '/signals/one/work';
  const queued = n => expect.poll(() => request(topic + '?waiting')).toBe(String(n));
  const first = request(topic);
  await queued(1);
  const second = request(topic);
  await queued(2);
  expect(await request('/signals/other/work', { method: 'PUT' })).toBe('0');
  expect(await request('/signals/one/other', { method: 'POST' })).toBe('false');
  expect(await request(topic, { method: 'POST' })).toBe('true');
  expect(await first).toBe('signalled');
  const third = request(topic);
  await queued(2);
  expect(await request(topic, { method: 'PUT' })).toBe('2');
  expect(await Promise.all([second, third])).toEqual(['signalled', 'signalled']);
  expect(await request(topic + '?waiting')).toBe('0');
});

test('aborting or timing out a long poll removes its waiter', async () => {
  const topic = '/signals/cancel/work';
  const client = new AbortController();
  const pending = request(topic, { signal: client.signal });
  await expect.poll(() => request(topic + '?waiting')).toBe('1');
  client.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await expect.poll(() => request(topic + '?waiting')).toBe('0');
  expect(await request(topic + '?timeout_ms=0')).toBe('timeout');
  expect(await request(topic, { method: 'POST' })).toBe('false');
});

test('scheduled events preserve their cron and timestamp and propagate handler errors', async () => {
  const ctx = createExecutionContext();
  const event = createScheduledController({ cron: '0 * * * *', scheduledTime: new Date(1234567890123) });
  await worker.scheduled(event, env, ctx);
  await waitOnExecutionContext(ctx);
  expect(await env.SEEN.get('cron')).toBe('0 * * * * 1234567890123');
  const bad = createScheduledController({ cron: 'bad' });
  await expect(worker.scheduled(bad, env, createExecutionContext())).rejects.toThrow('a bad cron');
});

test('the bound queue delivers HTTP submissions and retries before writing KV', async () => {
  for (const [body, attempts] of [['work', '1'], ['later', '2']]) {
    expect(await request('/jobs', { method: 'POST', body }, 202)).toBe('queued');
    await expect.poll(() => env.SEEN.get('job:' + body)).toBe(attempts);
  }
});

function batch(...bodies) {
  return createMessageBatch('rattle-jobs', bodies.map((body, index) => ({
    id: String(index), timestamp: new Date(0), attempts: 1, body,
  })));
}

test('the consumer retries only the requested message and preserves explicit acks on failure', async () => {
  const mixed = batch({ json: true }, 'later');
  const ctx = createExecutionContext();
  await worker.queue(mixed, env, ctx);
  const result = await getQueueResult(mixed, ctx);
  expect(result.retryMessages.map(message => message.msgId)).toEqual(['1']);
  expect(await env.SEEN.get('job:{"json":true}')).toBe('1');

  const failed = batch('done', 'bad');
  const other = createExecutionContext();
  await expect(worker.queue(failed, env, other)).rejects.toThrow('a bad message');
  expect((await getQueueResult(failed, other)).explicitAcks).toEqual(['0']);
});

test('a service binding forwards method and body to another Worker', async () => {
  const response = await request('/service', { method: 'POST', body: 'héllo' });
  expect(JSON.parse(response)).toEqual({ method: 'POST', body: 'héllo' });
});

test('parallel fetches return results in input order even when the second finishes first', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(url => {
    if (url === 'https://one.example/') return first.promise;
    second.resolve(url);
    return Promise.resolve(new Response('two'));
  });
  try {
    const ctx = createExecutionContext();
    const result = worker.fetch(new Request('https://events.test/both'), env, ctx);
    expect(await second.promise).toBe('https://two.example/');
    expect(upstream).toHaveBeenCalledTimes(2);
    first.resolve(new Response('one'));
    expect(await (await result).text()).toBe('onetwo');
    await waitOnExecutionContext(ctx);
  } finally {
    upstream.mockRestore();
  }
});
