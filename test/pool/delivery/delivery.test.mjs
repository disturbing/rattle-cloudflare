import { env, exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('a request to a local producer triggers both tail and streaming trace handlers', async () => {
  expect(await env.SEEN.get('tail')).toBeNull();
  const reply = await env.PRODUCER.fetch('https://producer.test/');
  expect(await reply.text()).toBe('produced');
  // Local workerd supplies a null scriptName. The Worker writes it as JSON,
  // distinct from an absent KV entry or its fallback for an empty batch.
  await expect.poll(() => env.SEEN.get('tail')).toBe('null');
  await expect.poll(() => env.SEEN.get('trace:onset')).toBeTruthy();
  const invocation = await env.SEEN.get('trace:onset');
  await expect.poll(() => env.SEEN.get('trace:outcome')).toBe(invocation);
});

// Supply the same envelope fields that Miniflare sends to the Worker via RPC.
async function deliver(from, to) {
  const raw = new TextEncoder().encode(`From: <${from}>\r\nTo: <${to}>\r\nSubject: hi\r\n\r\nhéllo\r\n`);
  let rejection;
  await exports.default.email({
    from, to, raw: new Response(raw).body, rawSize: raw.byteLength,
    headers: new Headers({ from, to, subject: 'hi' }),
    setReject(reason) { rejection = reason; },
  });
  return { rejection, raw };
}

test('incoming mail retains the raw message bytes under the recipient address', async () => {
  const accepted = await deliver('ada@example.com', 'bob@example.com');
  expect(accepted.rejection).toBeUndefined();
  expect(await env.SEEN.get('email:bob@example.com', 'arrayBuffer')).toEqual(accepted.raw.buffer);
});

test('rejecting a sender reports the reason without storing the email', async () => {
  const rejected = await deliver('spam@example.com', 'eve@example.com');
  expect(rejected.rejection).toBe('no spam');
  expect(await env.SEEN.get('email:eve@example.com')).toBeNull();
});
