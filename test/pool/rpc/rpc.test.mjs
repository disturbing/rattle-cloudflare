import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';

const request = (path, init) => env.MATHS.fetch('https://rpc.test' + path, init);

test('HTTP routes call the default and named service bindings through Wasm', async () => {
  expect(await (await request('/add')).json()).toBe(42);
  const reversed = await request('/reverse', { method: 'POST', body: 'abc' });
  expect(await reversed.json()).toBe('cba');
  expect(await (await request('/whoami')).json()).toEqual({ role: 'owner' });
  const failure = await request('/fail');
  expect(failure.status).toBe(500);
  expect(await failure.text()).toBe('out of paper');
});

test('RPC callers cannot change binding props or access methods on a different entrypoint', async () => {
  expect(await env.ADMIN.whoami({ role: 'owner' })).toEqual({ role: 'guest' });
  // Convert workerd's pipelined RPC result to a plain Promise for Vitest.
  await expect(Promise.resolve(env.ADMIN.add(1, 2))).rejects.toThrow('Admin has no method add');
  await expect(Promise.resolve(env.MATHS.whoami())).rejects.toThrow('default has no method whoami');
  await expect(Promise.resolve(env.MATHS.add(1, '2'))).rejects.toThrow('argument 1 has to be an integer');
  expect(await env.MATHS.add(1, 2)).toBe(3);
});

test('a second service call preserves typed array offsets, empty blobs and JSON arrays', async () => {
  const part = new Uint8Array([9, 0, 255, 9]).subarray(1, 3);
  const [item, empty] = await env.MATHS.relay({ label: 'α', files: [part, [0, 255]] }, new Uint8Array());
  expect(item).toStrictEqual({ label: 'α', files: [new Uint8Array([0, 255]), [0, 255]] });
  expect(empty).toStrictEqual(new Uint8Array());
});

test('RPC transports a request stream, a streamed response and a callback', async () => {
  expect(await env.MATHS.shout(new Response('héllo').body)).toEqual(new TextEncoder().encode('HÉLLO'));
  const report = await env.MATHS.report('Ada');
  expect(report.status).toBe(200);
  expect(await report.text()).toBe('Ada: all well');
  const callback = await env.MATHS.forward(value => value * 3);
  try {
    expect(await callback(7)).toBe(21);
  } finally {
    callback[Symbol.dispose]();
  }
});

test('HTTP and JavaScript RPC callers share one named Durable Object', async () => {
  const counter = env.COUNTERS.getByName('from-rattle');
  expect(await (await request('/count')).json()).toEqual({ name: 'from-rattle', count: 2 });
  const updates = await Promise.all([counter.increment(1), counter.increment(1)]);
  expect(updates.map(update => update.count).sort()).toEqual([3, 4]);
  expect(await (await request('/count')).json()).toEqual({ name: 'from-rattle', count: 6 });
  expect(await env.COUNTERS.getByName('other').increment(1)).toEqual({ name: 'other', count: 1 });
});
