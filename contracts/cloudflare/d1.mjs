// The /both-notes handler relies on D1 rejecting a failed batch and leaving no partial write.
// https://developers.cloudflare.com/d1/worker-api/d1-database/#batch
async function checkBatch(db, table) {
  const insert = db.prepare(`INSERT INTO ${table} (id, body) VALUES (?, ?)`);
  const read = db.prepare(`SELECT id, body FROM ${table} ORDER BY id`);
  async function hasOnlyValidPair() {
    const { results } = await read.all();
    return results.length === 2 && results[0].id === 100 && results[0].body === 'first' &&
      results[1].id === 101 && results[1].body === 'last';
  }
  await db.batch([insert.bind(100, 'first'), insert.bind(101, 'last')]);
  if (!(await hasOnlyValidPair())) {
    return { status: 'contradicted', detail: 'A resolved D1 batch did not persist both notes.' };
  }

  try {
    await db.batch([insert.bind(102, 'first'), insert.bind(103, null)]);
    return { status: 'contradicted', detail: 'D1 resolved a batch violating NOT NULL.' };
  } catch (error) {
    // A network or quota error cannot serve as evidence of rollback.
    if (!/NOT NULL constraint failed/i.test(error.message)) throw error;
  }
  if (!(await hasOnlyValidPair())) {
    return { status: 'contradicted', detail: 'A rejected D1 batch changed the stored notes.' };
  }
  return { status: 'passed', detail: 'D1 committed both valid inserts and rolled back the invalid pair.' };
}

export async function probeD1({ DB }) {
  // Only this locally generated identifier enters SQL. Concurrent probes own separate tables.
  const table = 'probe_notes_' + crypto.randomUUID().replaceAll('-', '');
  let result;
  try {
    await DB.prepare(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`).run();
    try {
      result = await checkBatch(DB, table);
    } finally {
      await DB.prepare(`DROP TABLE ${table}`).run();
    }
    return result;
  } catch {
    if (result?.status === 'contradicted') return result;
    return { status: 'unavailable', detail: 'D1 setup, query or cleanup failed.' };
  }
}
