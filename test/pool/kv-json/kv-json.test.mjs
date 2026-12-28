import { env, exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

const request = (path, init) => exports.default.fetch(`https://users.test${path}`, init);
async function json(path, status, init) {
  const response = await request(path, init);
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toBe('application/json');
  return response.json();
}

test('escapes KV text in JSON, overwrites the value and observes a binding deletion', async () => {
  const bio = 'wrote "notes"\n東京\u0000';
  await env.USERS.put('ada', bio);
  expect(await json('/users/ada?x=/y', 200)).toEqual({ name: 'ada', bio });
  const updated = 'é'.repeat(40_000); // More than one Wasm page in UTF-8.
  expect(await json('/users/ada', 200, { method: 'PUT', body: updated })).toEqual({ name: 'ada', bio: updated });
  expect(await env.USERS.get('ada')).toBe(updated);
  expect(await json('/users/ada', 405, { method: 'DELETE' })).toEqual({ error: 'GET or PUT' });
  expect(await env.USERS.get('ada')).toBe(updated);
  await env.USERS.delete('ada');
  expect(await json('/users/ada', 404)).toEqual({ error: 'no such user' });
});

test('preserves binary KV data even when a JSON string needs replacement characters', async () => {
  const bytes = Uint8Array.of(65, 255, 66);
  const expected = { name: 'bytes', bio: 'A\uFFFDB' };
  expect(await json('/users/bytes', 200, { method: 'PUT', body: bytes })).toEqual(expected);
  expect(new Uint8Array(await env.USERS.get('bytes', 'arrayBuffer'))).toEqual(bytes);
  expect(await json('/users/bytes', 200)).toEqual(expected);
});

test('keeps simultaneous writes and reads separate, including an empty value', async () => {
  const users = Array.from({ length: 8 }, (_, index) => ({ name: `user-${index}`, bio: '🐝'.repeat(index) }));
  const written = await Promise.all(users.map(({ name, bio }) =>
    json(`/users/${name}`, 200, { method: 'PUT', body: bio })));
  expect(written).toEqual(users);
  expect(await Promise.all(users.map(({ name }) => json(`/users/${name}`, 200)))).toEqual(users);
});

test('reads location metadata from the current request, ignoring client headers', async () => {
  const places = [{ country: 'CA', city: 'Montréal' }, { country: 'JP', city: '東京' }];
  const locations = await Promise.all(places.map(cf =>
    json('/location', 200, { cf, headers: { 'cf-ipcountry': 'FR', city: 'Paris' } })));
  expect(locations).toEqual(places);
});

test('returns the first redirect in manual mode and follows it in the proxy', async () => {
  const first = await request('/redirect', { redirect: 'manual' });
  expect(first.status).toBe(302);
  expect(first.headers.get('location')).toBe('https://upstream.example/welcome');
  expect(await first.text()).toBe('redirecting');
  const last = await request('/proxy', { redirect: 'manual' });
  expect(last.status).toBe(200);
  expect(last.headers.get('x-upstream')).toBe('yes');
  expect(await last.text()).toBe('welcome');
});
