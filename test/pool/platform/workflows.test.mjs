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

// Our step bridge must handle a cached result without invoking the Rattle callback again.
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

// A late rollback starts a fresh Wasm invocation with the earlier step’s receipt.
test('a rejected payment wait delivers the original receipt to the rollback handler', async () => {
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
