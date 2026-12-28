import { env, exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

const post = (path, body) => exports.default.fetch(`https://services.test${path}`, { method: 'POST', body });

test('Tcp::hyperdrive carries binary data through the bound socket', async () => {
  const bytes = new Uint8Array([0, 255, 128, 42]);
  const reply = await post('/hyperdrive', bytes);
  expect(reply.status).toBe(200);
  expect(new Uint8Array(await reply.arrayBuffer())).toEqual(bytes);
});

test('a Rattle stream argument and chained calls preserve the binding response', async () => {
  const png = atob('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAAAAABawyK/AAAAC0lEQVR4nGNggAEAAAoAAX+AdF4AAAAASUVORK5CYII=');
  const bytes = Uint8Array.from(png, (byte) => byte.charCodeAt(0));
  const direct = await env.IMAGES.input(new Response(bytes).body).transform({ width: 2 }).output({ format: 'image/webp' });
  const expected = direct.response();
  const reply = await post('/resize', bytes);
  expect(reply.status).toBe(expected.status);
  expect(reply.headers.get('content-type')).toBe(expected.headers.get('content-type'));
  expect(new Uint8Array(await reply.arrayBuffer())).toEqual(new Uint8Array(await expected.arrayBuffer()));
});
