// Run against the local URL printed by Wrangler.
import assert from 'node:assert/strict';

const url = new URL('/echo', process.argv[2]);
if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
  throw new Error('Pass the local HTTP URL printed by wrangler dev');
}
await Promise.all(Array.from({ length: 10 }, async (_, index) => {
  const body = new Uint8Array([index, 0, 255, 42, 128]);
  const reply = await fetch(url, { method: 'POST', body, redirect: 'error' });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('x-source'), 'container');
  assert.deepEqual(new Uint8Array(await reply.arrayBuffer()), body);
}));
console.log('Ten concurrent binary round trips passed.');
