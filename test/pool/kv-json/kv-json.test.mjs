import { env, exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

const request = (path, init) => exports.default.fetch(`https://users.test${path}`, init);
async function json(path, status, init) {
  const response = await request(path, init);
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toBe('application/json');
  return response.json();
}

test('preserves binary KV data even when a JSON string needs replacement characters', async () => {
  const bytes = Uint8Array.of(65, 255, 66);
  const expected = { name: 'bytes', bio: 'A\uFFFDB' };
  expect(await json('/users/bytes', 200, { method: 'PUT', body: bytes })).toEqual(expected);
  expect(new Uint8Array(await env.USERS.get('bytes', 'arrayBuffer'))).toEqual(bytes);
  expect(await json('/users/bytes', 200)).toEqual(expected);
});
