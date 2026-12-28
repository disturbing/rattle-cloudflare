import { exports } from 'cloudflare:workers';
import { expect, test, vi } from 'vitest';

const request = (path, init) => exports.default.fetch('https://bindings.test' + path, init);

test('the AI call sends the prompt and gateway options and preserves BigInt as text', async () => {
  const prompt = 'héllo "you"\n🐍';
  const reply = await request('/ai', { method: 'POST', body: prompt });
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual({
    model: '@cf/test/echo', input: { prompt }, options: { gateway: { id: 'trial' } }, big: '12345678901234567890',
  });
});

test('AI Gateway returns a provider URL and a JSON response via an RPC target', async () => {
  const reply = await request('/gateway');
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual(['https://gateway.example/trial/openai', { via: 'trial', provider: 'workers-ai' }]);
});

test('the AI response stream reaches the client as server-sent events', async () => {
  const reply = await request('/ai-stream');
  expect(reply.status).toBe(200);
  expect(reply.headers.get('content-type')).toBe('text/event-stream');
  expect(await reply.text()).toBe('data: one\n\ndata: two\n\n');
});

test('binary arguments and results survive RPC through the AI binding', async () => {
  const reply = await request('/bytes', { method: 'POST', body: new Uint8Array([0, 128, 255]) });
  expect(reply.status).toBe(200);
  expect(reply.headers.get('content-type')).toBe('application/octet-stream');
  expect(new Uint8Array(await reply.arrayBuffer())).toEqual(new Uint8Array([255, 128, 0]));
});

test('the asset route serves a file from the local static assets directory', async () => {
  const reply = await request('/asset');
  expect(reply.status).toBe(200);
  expect(reply.headers.get('content-type')).toMatch(/^text\/plain/);
  expect((await reply.text()).trimEnd()).toBe('Hello from the local assets binding.');
});

test('dispatch selects the tenant and forwards the request URL, method and headers', async () => {
  const reply = await request('/dispatch?x=1', { method: 'POST', headers: { 'x-trace': 'pool' } });
  expect(reply.status).toBe(200);
  expect(reply.headers.get('x-method')).toBe('POST');
  expect(reply.headers.get('x-trace')).toBe('pool');
  expect(await reply.text()).toBe('tenant one got https://bindings.test/dispatch?x=1');
});

test('the proxy delivers the first byte before the upstream response finishes', async () => {
  const release = Promise.withResolvers();
  const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(new Uint8Array([1]));
      await release.promise;
      controller.enqueue(new Uint8Array([2]));
      controller.close();
    },
  }), { status: 206 }));
  try {
    const reply = await request('/proxy');
    expect(reply.status).toBe(206);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(new Request(...upstream.mock.calls[0]).url).toBe('https://upstream.example/slow');
    const reader = reply.body.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    release.resolve();
    expect((await reader.read()).value).toEqual(new Uint8Array([2]));
    expect((await reader.read()).done).toBe(true);
  } finally {
    release.resolve();
    upstream.mockRestore();
  }
});
