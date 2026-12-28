import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { expect, test } from 'vitest';
import development from '../../build/storage-dev/shim.mjs';
import release from '../../../examples/storage/build/shim.mjs';

// Capture exactly what our descriptor-3 adapter would send to D1. The first
// rejection exercises JSPI recovery without depending on database behavior.
async function exercise(worker) {
  const batches = [];
  const DB = {
    prepare(sql) { return { bind: (...values) => ({ sql, values }) }; },
    async batch(statements) {
      batches.push(statements);
      if (batches.length === 1) throw new Error('batch failed');
    },
  };
  const replies = [];
  for (const body of ['', 'retry']) {
    const context = createExecutionContext();
    const request = new Request('https://storage.test/both-notes', { method: 'POST', body });
    const response = await worker.fetch(request, { DB }, context);
    replies.push([response.status, await response.text()]);
    await waitOnExecutionContext(context);
  }
  return { batches, replies };
}

test('both Wasm builds preserve SQL parameters and recover after a rejected batch', async () => {
  const sql = 'INSERT INTO notes (id, body) VALUES (?, ?)';
  const expected = {
    batches: [null, 'last'].map(value => [{ sql, values: [100, 'first'] }, { sql, values: [101, value] }]),
    replies: [[500, 'batch failed'], [201, 'added']],
  };
  expect(await exercise(development)).toEqual(expected);
  expect(await exercise(release)).toEqual(expected);
});
