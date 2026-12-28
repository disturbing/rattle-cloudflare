import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('the pg adapter binds each value separately over a local Hyperdrive connection', async () => {
  await Promise.all(["D'Arcy 🐍", "' || current_user || '", ''].map(async name => {
    const reply = await env.LOOKUP.fetch('https://worker.test/lookup', { method: 'POST', body: name });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual([{ name, answer: 42 }]);
  }));
});
