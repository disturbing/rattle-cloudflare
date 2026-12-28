// Optional integration test. Build the Rattle example first. Docker supplies a disposable local database.
import { postgresWorker } from './database.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('Hyperdrive passes a parameter to PostgreSQL without mixing it into the query', async (t) => {
  const fixture = postgresWorker();
  t.after(fixture.stop);
  const worker = new Miniflare(convertV4MiniflareOptions(fixture.options));
  t.after(() => worker.dispose());
  const name = "D'Arcy 🐍";
  const response = await worker.dispatchFetch('https://worker.test/lookup', { method: 'POST', body: name });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ name, answer: 42 }]);
});
