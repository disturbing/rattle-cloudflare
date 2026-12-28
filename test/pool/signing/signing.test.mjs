import { createHmac } from 'node:crypto';
import { env, exports } from 'cloudflare:workers';
import { afterEach, expect, test, vi } from 'vitest';

const payload = new Uint8Array([0, 255, 13, 10, 128]);
const signature = 'sha256=' + createHmac('sha256', env.WEBHOOK_SECRET).update(payload).digest('hex');
const webhook = (body, ...signatures) => exports.default.fetch('https://signing.test/webhook', {
  method: 'POST', body, headers: signatures.map(value => ['X-Hub-Signature-256', value]),
});

afterEach(() => vi.restoreAllMocks());

test('duplicate signature headers cannot reach Web Crypto or the App', async () => {
  const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const verifier = vi.spyOn(crypto.subtle, 'verify');
  const response = await webhook(payload, signature, signature);
  expect(response.status).toBe(401);
  expect(verifier).not.toHaveBeenCalled();
  expect(outbound).not.toHaveBeenCalled();
});

test('a Web Crypto failure returns a generic 500 and stops before App lookup', async () => {
  const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const verifier = vi.spyOn(crypto.subtle, 'verify').mockRejectedValueOnce(new Error('verifier unavailable'));
  const response = await webhook(payload, signature);
  expect(verifier).toHaveBeenCalledTimes(1);
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('webhook processing failed');
  expect(outbound).not.toHaveBeenCalled();
});
