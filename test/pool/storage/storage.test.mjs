import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, test } from 'vitest';

const request = (path, init) => exports.default.fetch(`https://storage.test${path}`, init);
async function expectText(path, status, text, init) {
  const response = await request(path, init);
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(text);
}

test('reads text and JSON variables without exposing bindings or inherited properties', async () => {
  await expectText('/variables/GREETING', 200, 'héllo');
  await expectText('/variables/EMPTY', 200, '');
  await expectText('/variables/LIMITS', 200, '{"most":3}');
  await expectText('/variables/toString', 404, 'not set');
  await expectText('/variables/DB', 500, 'DB is a binding, not a variable');
});

describe('D1 notes', () => {
  beforeEach(async () => {
    // The pool isolates storage by file. Each test needs its own empty table.
    await env.DB.exec('DROP TABLE IF EXISTS notes');
    await env.DB.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  });

  test('binds SQL-looking text and reads back rows in ID order', async () => {
    const note = "café'); DROP TABLE notes; --";
    await expectText('/notes', 201, '1', { method: 'POST', body: note });
    expect(await env.DB.prepare('SELECT body FROM notes WHERE id = ?').bind(1).first('body')).toBe(note);
    await env.DB.prepare('INSERT INTO notes (id, body) VALUES (?, ?)').bind(0, 'earlier').run();
    await expectText('/notes', 200, `id,body\n0,earlier\n1,${note}`);
  });

  test('rolls back the first insert when the second violates NOT NULL, then commits both on retry', async () => {
    const failed = await request('/both-notes', { method: 'POST' });
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain('NOT NULL constraint failed: notes.body');
    const rows = env.DB.prepare('SELECT id, body FROM notes ORDER BY id');
    expect(await rows.raw()).toEqual([]);
    await expectText('/both-notes', 201, 'added', { method: 'POST', body: 'retry' });
    expect(await rows.raw()).toEqual([[100, 'first'], [101, 'last']]);
  });
});

test('round-trips null, integer, real, text and blob, rejecting an inexact i64', async () => {
  await expectText('/values', 200, 'same');
  await expectText('/too-large', 500, "D1 can't hold the integer 9223372036854775807 exactly");
});

test('writes binary R2 data, streams it, replaces it and removes it', async () => {
  const bytes = Uint8Array.from({ length: 256 * 1024 + 7 }, (_, index) => index % 251);
  const path = '/files/assets/data';
  await expectText(path, 201, 'stored', {
    method: 'PUT', body: bytes, headers: { 'content-type': 'image/x-test' },
  });
  const head = await env.FILES.head('assets/data');
  expect(head.size).toBe(bytes.length);
  expect(head.httpMetadata.contentType).toBe('image/x-test');
  const download = await request('/downloads/assets/data');
  expect(download.status).toBe(200);
  expect(download.headers.get('content-type')).toBe('image/x-test');
  let offset = 0;
  for await (const chunk of download.body) {
    expect(chunk.every((byte, index) => byte === bytes[offset + index])).toBe(true);
    offset += chunk.length;
  }
  expect(offset).toBe(bytes.length);
  await expectText(path, 201, 'stored', { method: 'PUT', body: 'updated' });
  await expectText(path, 200, 'updated');
  await expectText(path, 200, 'deleted', { method: 'DELETE' });
  expect(await env.FILES.head('assets/data')).toBeNull();
  await expectText('/downloads/assets/data', 404, 'no such file');
});

test('reads an R2 range by byte offset and distinguishes empty downloads from misses', async () => {
  await expectText('/range', 404, 'no such file');
  await env.FILES.put('range/abc', 'éabcde');
  await expectText('/range', 200, 'abc');
  await env.FILES.put('empty', '');
  const empty = await request('/downloads/empty');
  expect(empty.status).toBe(200);
  expect(empty.headers.get('content-type')).toBe('application/octet-stream');
  expect((await empty.arrayBuffer()).byteLength).toBe(0);
});

test('follows R2 and KV cursors within a prefix', { timeout: 30_000 }, async () => {
  await env.FILES.put('many-other', '');
  await env.USERS.put('many-other', '');
  // Both APIs return up to 1,000 keys per page. Seed in bounded batches.
  for (let start = 0; start < 1000; start += 20) {
    const names = Array.from({ length: 20 }, (_, index) => `many/${start + index}`);
    await Promise.all(names.flatMap(name => [env.FILES.put(name, ''), env.USERS.put(name, '')]));
  }
  await env.FILES.put('many/extra', '');
  await env.USERS.put('many/extra', '');
  await env.USERS.put('many/another', '');
  await expectText('/keys', 200, '1001 in 2;1002 in 2;');
});
