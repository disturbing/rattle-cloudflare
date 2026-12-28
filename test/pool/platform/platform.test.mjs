import { env, exports } from 'cloudflare:workers';
import { expect, inject, test } from 'vitest';

const fetchWorker = (path, init) => exports.default.fetch(`https://platform.test${path}`, init);
const post = (path, body) => fetchWorker(path, { method: 'POST', body });

test('the public route can enable pass-through and still answer directly', async () => {
  const response = await fetchWorker('/public');
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('served by the Worker');
});

test('JSON preserves numeric literals and Unicode and rejects malformed input', async () => {
  const json = '{"n":12345678901234567890,"nested":[true,null,{"name":"café 🐍"}]}';
  const response = await post('/json', json);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(json);
  const invalid = await post('/json', '[1,]');
  expect(invalid.status).toBe(500);
  expect(await invalid.text()).toMatch(/^not JSON, at byte \d+$/);
});

test('counts bytes across multiple chunks and an empty body', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(128 * 1024));
      controller.enqueue(new Uint8Array(4));
      controller.close();
    },
  });
  expect(await (await post('/count', body)).text()).toBe('131076 true');
  expect(await (await post('/count')).text()).toBe('0 false');
});

test('the Worker reads, replaces and removes an entry in the shared default Cache', async () => {
  const key = 'https://cache.example/a';
  await caches.default.put(key, new Response('seed', { headers: { 'cache-control': 'max-age=86400' } }));
  expect(await (await fetchWorker('/cache')).text()).toBe('true kept true');
  expect(await caches.default.match(key)).toBeUndefined();
  expect(await (await fetchWorker('/cache')).text()).toBe('false kept true');
});

test('a dynamically loaded child echoes binary data but cannot see the parent KV namespace', async () => {
  const bytes = new Uint8Array([0, 128, 255, 13, 10]);
  const reply = await post('/child', bytes);
  expect(reply.status).toBe(201);
  expect(reply.headers.get('x-visibility')).toBe('isolated');
  expect(new Uint8Array(await reply.arrayBuffer())).toEqual(bytes);
});

test('reads local version metadata, writes an analytics point and checks the rate limiter', async () => {
  expect(await (await fetchWorker('/version')).json()).toBe(env.VERSION.id);
  expect(await (await fetchWorker('/point')).json()).toBeNull();
  expect(await (await fetchWorker('/limit')).text()).toBe('allowed');
});

test('rejects missing binding methods and inherited names', async () => {
  const method = await fetchWorker('/no-method');
  expect(method.status).toBe(500);
  expect(await method.text()).toBe('LIMIT has no method nothing');
  const binding = await fetchWorker('/no-binding');
  expect(binding.status).toBe(500);
  expect(await binding.text()).toBe('no binding named toString');
});

test('rewrites a streamed page, escaping replacement text and removing drafts', async () => {
  const reply = await post('/html', '<h1>Old</h1><p class="draft">secret</p><p>café 🐍</p>');
  expect(reply.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(await reply.text()).toBe('<h1>Rattle &lt;Workers&gt; &amp; friends</h1><p>café 🐍</p>');
});

test('streams binary requests and propagates writer failures to the reader', async () => {
  const body = new Uint8Array(256 * 1024);
  body.set([1, 0, 255], body.length - 3);
  const reply = await post('/echo', body);
  expect(reply.headers.get('content-type')).toBe('application/octet-stream');
  expect(await reply.arrayBuffer()).toEqual(body.buffer);
  expect(await (await fetchWorker('/written')).text()).toBe('line 0\nline 1\nline 2\n');
  await expect((await fetchWorker('/broken')).text()).rejects.toThrow();
});

test('a service binding echoes binary data through the Worker connect handler', async () => {
  const socket = exports.default.connect('echo:1234', { allowHalfOpen: true });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader({ mode: 'byob' });
  const bytes = new Uint8Array([0, 255, 42, 128]);
  try {
    await writer.write(bytes);
    const { value } = await reader.readAtLeast(bytes.length, new Uint8Array(bytes.length));
    expect(value).toEqual(bytes);
    await writer.close();
  } finally {
    await socket.close();
  }
});

test('outbound TCP finishes writing before reading the loopback response', async () => {
  const response = await post('/tcp', `127.0.0.1:${inject('tcpPort')}`);
  expect(await response.text()).toBe('heard ping');
  expect(response.status).toBe(200);
});

test('the Rattle WebSocket client upgrades, exchanges a message and closes with the Rattle server', async () => {
  const response = await env.CLIENT.fetch('https://client.test/socket-client', {
    method: 'POST', body: 'https://peer.test/socket',
  });
  expect(await response.text()).toBe('you said hi');
  expect(response.status).toBe(200);
});

test('a WebSocket handles text, binary data and a Worker-initiated close', async () => {
  const response = await fetchWorker('/socket', { headers: { upgrade: 'websocket' } });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  socket.binaryType = 'arraybuffer';
  const once = (name) => new Promise((resolve) => socket.addEventListener(name, resolve, { once: true }));
  const closed = once('close');
  socket.accept();
  try {
    const message = once('message');
    socket.send('café');
    expect((await message).data).toBe('you said café');
    const echo = once('message');
    const bytes = new Uint8Array([0, 255, 128]);
    socket.send(bytes);
    expect(new Uint8Array((await echo).data)).toEqual(bytes);
    socket.send('bye');
    expect(await closed).toMatchObject({ code: 3000, reason: 'bye' });
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close();
  }
});
