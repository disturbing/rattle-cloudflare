import { exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('one named object forwards concurrent binary requests to the Echo container', async () => {
  await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    const body = new Uint8Array([index, 0, 255, 42, 128]);
    const reply = await exports.default.fetch('https://worker.test/echo', { method: 'POST', body });
    expect(reply.status).toBe(200);
    expect(reply.headers.get('x-source')).toBe('container');
    expect(new Uint8Array(await reply.arrayBuffer())).toEqual(body);
  }));
}, 60_000);
