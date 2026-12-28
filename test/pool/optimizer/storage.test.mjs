import { env } from 'cloudflare:workers';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { expect, test } from 'vitest';
import development from '../../build/storage-dev/shim.mjs';
import release from '../../../examples/storage/build/shim.mjs';

// Compare the two compiler paths on the same sequence, with independent D1
// state. Observe the database directly so two matching error replies can't pass.
async function exercise(worker, DB) {
  await DB.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  const replies = [];
  const rows = () => DB.prepare('SELECT id, body FROM notes ORDER BY id').raw();
  async function send(path, body) {
    const context = createExecutionContext();
    const request = new Request('https://storage.test' + path, body === undefined ? {} : { method: 'POST', body });
    const response = await worker.fetch(request, { DB }, context);
    replies.push([response.status, response.headers.get('content-type'), await response.text()]);
    await waitOnExecutionContext(context);
  }
  await send('/both-notes', '');
  expect(await rows()).toEqual([]);
  await send('/notes', 'café 🐍');
  await send('/both-notes', 'retry');
  await send('/notes');
  expect(replies.map(([status]) => status)).toEqual([500, 201, 201, 200]);
  expect(replies.at(-1)[2]).toBe('id,body\n1,café 🐍\n100,first\n101,last');
  expect(await rows()).toEqual([[1, 'café 🐍'], [100, 'first'], [101, 'last']]);
  return replies;
}

test('development and optimized modules agree across a D1 rollback and recovery', async () => {
  const expected = await exercise(development, env.DEV);
  expect(await exercise(release, env.RELEASE)).toEqual(expected);
});
