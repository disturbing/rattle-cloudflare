import { introspectWorkflowInstance } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

const order = (id, method = 'GET', value) => exports.default.fetch(`https://shop.test/orders/${id}`, {
  method, body: JSON.stringify(value),
});

async function start(id, item) {
  const reply = await order(id, 'POST', item);
  expect(reply.status).toBe(201);
  expect(await reply.text()).toBe(id);
}

test('retries the reservation, accepts only the paid event and returns the Workflow output over HTTP', async () => {
  const id = 'purchased';
  const item = { sku: 'café', count: 2 };
  const paid = { cents: 500 };
  await using instance = await introspectWorkflowInstance(env.ORDERS, id);
  await start(id, item);
  expect(await instance.waitForStepResult({ name: 'reserve' })).toBe('reserved on try 2');
  expect(await instance.waitForStepResult({ name: 'hold' })).toBe(`receipt:${id}`);

  const handle = await env.ORDERS.get(id);
  using events = await handle.subscribe({ filter: ['sleep_completed', 'wait_started'] });
  expect((await events.next()).value.type).toBe('sleep_completed');
  expect((await events.next()).value).toMatchObject({ type: 'wait_started', eventType: 'paid' });
  await handle.sendEvent({ type: 'unpaid', payload: { cents: 0 } });
  const sent = await order(id, 'PUT', paid);
  expect(sent.status).toBe(200);
  expect(await sent.text()).toBe('sent');

  await instance.waitForStatus('complete');
  const output = { item, reserved: 'reserved on try 2', paid };
  expect(await instance.getOutput()).toEqual(output);
  expect(await (await order(id)).json()).toMatchObject({ status: 'complete', output });
  expect(await env.SEEN.get(`tries:${id}`)).toBe('xx');
  expect(await env.SEEN.get(`released:${id}`)).toBeNull();
});

test('restarting at payment reuses the completed reservation without repeating its KV write', async () => {
  const id = 'replayed';
  await using instance = await introspectWorkflowInstance(env.ORDERS, id);
  await start(id, { sku: 'tea' });
  const handle = await env.ORDERS.get(id);
  async function pay(cents) {
    using events = await handle.subscribe({ filter: ['wait_started'] });
    expect((await events.next()).value.eventType).toBe('paid');
    expect(await (await order(id, 'PUT', { cents })).text()).toBe('sent');
    await instance.waitForStatus('complete');
    expect(await instance.getOutput()).toMatchObject({ reserved: 'reserved on try 2', paid: { cents } });
    expect(await env.SEEN.get(`tries:${id}`)).toBe('xx');
  }
  await pay(100);
  await handle.restart({ from: { name: 'payment', type: 'waitForEvent' } });
  await pay(200);
});

test('a non-retryable refusal rolls back the hold using the receipt from the completed step', async () => {
  const id = 'refused';
  await using instance = await introspectWorkflowInstance(env.ORDERS, id);
  await start(id, { refuse: true });
  await instance.waitForStatus('errored');
  const error = await instance.getError();
  expect(error.message).toMatch(/NonRetryableError|refused/);
  const handle = await env.ORDERS.get(id);
  using events = await handle.subscribe({ filter: ['attempt_errored', 'rollback_step_completed'] });
  expect((await events.next()).value).toMatchObject({ type: 'attempt_errored', attempt: 1, error: { message: 'busy' } });
  expect((await events.next()).value).toMatchObject({
    type: 'attempt_errored', attempt: 1, error: { message: expect.stringContaining('refused') },
  });
  expect((await events.next()).value.type).toBe('rollback_step_completed');
  expect((await events.next()).done).toBe(true);
  expect(await (await order(id)).json()).toMatchObject({ status: 'errored', error });
  expect(await env.SEEN.get(`released:${id}`)).toBe(`receipt:${id}`);
  expect(await env.SEEN.get(`tries:${id}`)).toBe('xx');
});

test('a reservation that keeps timing out exhausts three retries before any hold', async () => {
  const id = 'unavailable';
  await using instance = await introspectWorkflowInstance(env.ORDERS, id);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await m.forceStepTimeout({ name: 'reserve' });
  });
  await start(id, { sku: 'tea' });
  await instance.waitForStatus('errored');
  const handle = await env.ORDERS.get(id);
  using events = await handle.subscribe({ filter: ['attempt_errored', 'rollback_step_completed'] });
  for (const attempt of [1, 2, 3, 4]) {
    expect((await events.next()).value).toMatchObject({ type: 'attempt_errored', attempt });
  }
  expect((await events.next()).done).toBe(true);
  expect((await instance.getError()).message).toContain('Execution timed out');
  expect(await env.SEEN.get(`released:${id}`)).toBeNull();
});

test('payment timeout also releases the hold without waiting a minute', async () => {
  const id = 'expired';
  await using instance = await introspectWorkflowInstance(env.ORDERS, id);
  await instance.modify(async (m) => {
    await m.forceEventTimeout({ name: 'payment' });
  });
  await start(id, { sku: 'tea' });
  await instance.waitForStatus('errored');
  expect((await instance.getError()).message).toContain('Execution timed out');
  expect(await env.SEEN.get(`released:${id}`)).toBe(`receipt:${id}`);
});
