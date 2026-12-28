import { exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

// Parsing and formatting sit outside the pure arithmetic contracts.
test('a query above u32::MAX falls back to the default instead of wrapping', async () => {
  const response = await exports.default.fetch('https://rules.test/page?size=4294967296');
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('20');
});

test('line splitting preserves non-UTF-8 bytes across the HTTP boundary', async () => {
  const body = new Uint8Array([0, 255, 10, 0]);
  const response = await exports.default.fetch('https://rules.test/longest', { method: 'POST', body });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('2');
});
