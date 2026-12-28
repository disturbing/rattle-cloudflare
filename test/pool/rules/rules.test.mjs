import { exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

// Exercise the HTTP parsing and formatting around the contracts in limits.rt.
test.each([
  ['/page', 20],
  ['/page?size=0', 1],
  ['/page?size=1', 1],
  ['/page?size=37', 37],
  ['/page?size=100', 100],
  ['/page?size=4294967295', 100],
  ['/page?size=4294967296', 20],
  ['/price?cents=4294967295&percent=0', 4294967295],
  ['/price?percent=50&cents=4294967295', 2147483648],
  ['/price?cents=99&percent=100', 0],
  ['/price?cents=99&percent=101', 0],
])('GET %s returns %i', async (path, expected) => {
  const response = await exports.default.fetch('https://rules.test' + path);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(await response.text()).toBe(String(expected));
});

test.each([
  ['', 0],
  ['\n\n', 0],
  ['ab\néé\nabc', 4],
  [new Uint8Array([0, 255, 10, 0]), 2],
])('POST /longest measures lines in bytes for %j', async (body, length) => {
  const response = await exports.default.fetch('https://rules.test/longest', { method: 'POST', body });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(String(length));
});

test('unknown paths use the 404 branch of the status contract', async () => {
  const response = await exports.default.fetch('https://rules.test/missing');
  expect(response.status).toBe(404);
  expect(await response.text()).toBe('no such page');
});
