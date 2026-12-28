import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../../examples/platform/build/shim.mjs';
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('the Rattle WebSocket client upgrades, exchanges a message and closes with the Rattle server', async () => {
  const response = await env.CLIENT.fetch('https://client.test/socket-client', {
    method: 'POST', body: 'https://peer.test/socket',
  });
  expect(await response.text()).toBe('you said hi');
  expect(response.status).toBe(200);
});

test('the rate limit adapter sends the key and decodes both verdicts', async () => {
  for (const success of [true, false]) {
    const calls = [];
    const LIMIT = { limit(input) { calls.push(input); return { success }; } };
    const context = createExecutionContext();
    const reply = await worker.fetch(new Request('https://worker.test/limit'), { LIMIT }, context);
    expect(await reply.text()).toBe(success ? 'allowed' : 'over');
    await waitOnExecutionContext(context);
    expect(calls).toEqual([{ key: 'someone' }]);
  }
});
