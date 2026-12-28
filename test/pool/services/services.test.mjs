import { adminSecretsStore } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, test } from 'vitest';

const fetchWorker = (path, init) => exports.default.fetch(`https://services.test${path}`, init);
const post = (path, body) => fetchWorker(path, { method: 'POST', body });
async function json(result) {
  const response = await result;
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text);
}

test('Tcp::hyperdrive exchanges a PostgreSQL SSLRequest with a local TCP peer', async () => {
  const reply = await post('/hyperdrive', new Uint8Array([0, 0, 0, 8, 4, 210, 22, 47]));
  expect(new Uint8Array(await reply.arrayBuffer())).toEqual(new Uint8Array([78]));
  expect(reply.status).toBe(200);
});

test('Secrets Store reflects rotation and reports a deleted secret', async () => {
  const admin = adminSecretsStore(env.TOKEN);
  try {
    const id = await admin.create('test-only');
    expect(await json(fetchWorker('/secret'))).toBe(true);
    await admin.update('rotated', id);
    expect(await json(fetchWorker('/secret'))).toBe(false);
    await admin.delete(id);
    const missing = await fetchWorker('/secret');
    expect(missing.status).toBe(502);
    expect(await missing.text()).toContain('not found');
  } finally {
    admin[Symbol.dispose]();
  }
});

test('Flagship returns the typed default and reports a missing flag', async () => {
  expect(await json(fetchWorker('/flag'))).toMatchObject({
    flagKey: 'beta', value: false, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND',
  });
});

test('send_email captures an allowed message locally and rejects other recipients', async () => {
  expect(await json(post('/email', 'recipient@example.com'))).toMatchObject({ messageId: expect.any(String) });
  const denied = await post('/email', 'other@example.com');
  expect(denied.status).toBe(502);
  expect(await denied.text()).toContain('other@example.com not allowed');
});

test('Stream stores a blob sent through a Rattle stream argument without transcoding', async () => {
  const bytes = new Uint8Array([0, 0, 0, 8, 102, 116, 121, 112]);
  const { id } = await json(post('/upload', bytes));
  const details = await env.VIDEOS.video(id).details();
  expect(details).toMatchObject({ id, creator: 'rattle', size: bytes.length });
});

test('Images reads PNG dimensions and returns a resized WebP through chained calls', async () => {
  const png = atob('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAAAAABawyK/AAAAC0lEQVR4nGNggAEAAAoAAX+AdF4AAAAASUVORK5CYII=');
  const bytes = Uint8Array.from(png, (byte) => byte.charCodeAt(0));
  expect(await json(post('/image', bytes))).toMatchObject({
    format: 'image/png', width: 4, height: 2,
  });
  const resized = await post('/resize', bytes);
  expect(resized.headers.get('content-type')).toBe('image/webp');
  expect(await env.IMAGES.info(resized.body)).toMatchObject({ format: 'image/webp', width: 2, height: 1 });
});

test('the local Pipelines send stub maps a void result to JSON null', async () => {
  expect(await json(fetchWorker('/pipeline'))).toBeNull();
});

describe('binding contracts with stand-ins', () => {
  test.each([['mtls', 'certificate'], ['vpc', 'private']])('%s fetch preserves the request and status', async (path, via) => {
    const response = await fetchWorker(`/${path}?q=1`, { method: 'PUT', headers: { 'x-trace': 'abc' }, body: 'payload' });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ via, method: 'PUT', url: `https://services.test/${path}?q=1`, trace: 'abc', body: 'payload' });
  });

  test('AI Search chains namespace lookup and search over RPC', async () => {
    expect(await json(post('/search', 'café'))).toMatchObject({
      search_query: 'café', chunks: [{ score: 0.9, item: { key: 'README.md' } }],
    });
  });

  test('Vectorize receives signed fractional values and returns metadata', async () => {
    expect(await json(post('/vector', '[-0.25, 0.5]'))).toEqual({
      count: 1, matches: [{ id: 'doc', score: 0.875, metadata: { title: 'Guide' } }],
    });
  });

  test('K2 receives bytes nested in a batch of records', async () => {
    expect(await json(post('/k2', new Uint8Array([0, 255, 128])))).toEqual({ success: true });
  });

  test('Browser Run quickAction returns a binary response', async () => {
    const response = await fetchWorker('/screenshot');
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
  });
});
