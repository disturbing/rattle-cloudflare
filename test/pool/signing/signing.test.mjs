import { Buffer } from 'node:buffer';
import { createHmac, verify } from 'node:crypto';
import { env, exports } from 'cloudflare:workers';
import { afterEach, expect, test, vi } from 'vitest';

const payload = new Uint8Array([0, 255, 13, 10, 128]);
const signature = 'sha256=' + createHmac('sha256', env.WEBHOOK_SECRET).update(payload).digest('hex');
const webhook = (body, ...signatures) => exports.default.fetch('https://signing.test/webhook', {
  method: 'POST', body, headers: signatures.map(value => ['X-Hub-Signature-256', value]),
});

afterEach(() => vi.restoreAllMocks());

test.each([
  ['missing signature', payload],
  ['duplicate signature', payload, signature, signature],
  ['truncated signature', payload, signature.slice(0, -1)],
  ['wrong algorithm', payload, signature.replace('sha256=', 'sha1=')],
  ['changed body', payload.subarray(1), signature],
])('rejects a delivery with a %s before any App request', async (_, body, ...headers) => {
  const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const response = await webhook(body, ...headers);
  expect(response.status).toBe(401);
  expect(await response.text()).toBe('invalid signature');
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

test('a verified binary delivery produces a signed GitHub App token', async () => {
  const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('private reply'));
  const response = await webhook(payload, signature);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('verified');
  expect(outbound).toHaveBeenCalledTimes(1);
  const request = new Request(...outbound.mock.calls[0]);
  expect(request.url).toBe('https://api.github.com/app');
  expect(request.method).toBe('GET');
  expect(request.headers.get('user-agent')).toBe('rattle-cloudflare');
  const token = request.headers.get('authorization');
  expect(token).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const [header, payloadPart, tokenSignature] = token.slice(7).split('.');
  const decode = value => JSON.parse(Buffer.from(value, 'base64url').toString());
  expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
  const { iss, iat, exp } = decode(payloadPart);
  expect(iss).toBe(env.GITHUB_CLIENT_ID);
  expect(Number.isSafeInteger(iat) && Number.isSafeInteger(exp)).toBe(true);
  expect(exp - iat).toBe(600);
  expect(verify('RSA-SHA256', Buffer.from(header + '.' + payloadPart),
    env.TEST_PUBLIC_KEY, Buffer.from(tokenSignature, 'base64url'))).toBe(true);
});

test('a redirect from GitHub fails without forwarding the token', async () => {
  const outbound = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.redirect('https://elsewhere.test/'));
  const response = await webhook(payload, signature);
  expect(response.status).toBe(502);
  expect(await response.text()).toBe('GitHub App lookup failed');
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(new Request(...outbound.mock.calls[0]).redirect).toBe('manual');
});
