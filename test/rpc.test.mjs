// Runs the RPC example in workerd, called by itself and by a Worker in JavaScript.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/rpc/build/', import.meta.url));
const fixture = fileURLToPath(new URL('./build/rpc/', import.meta.url));
const caller = `
  import { RpcTarget } from 'cloudflare:workers';
  class Accumulator extends RpcTarget {
    total = 0;
    add(n) { this.total += n; return this.total; }
  }
  const calls = {
    add: ({ MATHS }) => MATHS.add(2, 3),
    wrong: ({ MATHS }) => MATHS.add(2, 'three'),
    reverse: async ({ MATHS }) => {
      const given = await MATHS.reverse(new Uint8Array([1, 2, 255]));
      return [given instanceof Uint8Array, [...given]];
    },
    echo: ({ MATHS }) => MATHS.echo({ file: new Uint8Array(3).buffer, 'né': [true, null, 1.5] }, new Date(5), undefined, new Map([['a', 1]])),
    bundle: async ({ MATHS }) => {
      const view = new Uint8Array([99, 0, 255, 42, 99]).subarray(1, 4);
      const [item, empty] = await MATHS.bundle({ name: 'café', files: [view, new Uint8Array([8, 9]).buffer] }, new Uint8Array());
      return [item.name, ...[...item.files, empty].map(bytes => [bytes instanceof Uint8Array, [...bytes]])];
    },
    relay: async ({ MATHS }) => {
      const part = new Uint8Array([77, 0, 255, 88]).subarray(1, 3);
      const [item, empty] = await MATHS.relay({ label: 'α', data: [part, new Uint8Array([2, 3]).buffer, [4, 5]] }, new Uint8Array());
      return [item.label, ...[...item.data, empty].map(value => [value instanceof Uint8Array, [...value]])];
    },
    relayPlain: ({ MATHS }) => MATHS.relay({ label: 'plain', numbers: [1, 2] }),
    literal: ({ MATHS }) => MATHS.bundle({ $bytes: 0, label: 'plain' }, { $date: 5 }, { $stream: 0 }),
    missingBlob: ({ MATHS }) => MATHS.bundle({ $bytes: 1 }, new Uint8Array([1])),
    invalidBlob: ({ MATHS }) => MATHS.bundle({ $bytes: '0' }, new Uint8Array([1])),
    bare: ({ MATHS }) => MATHS.echo(),
    forwardedCallback: async ({ MATHS }) => {
      const fn = await MATHS.forward((x) => x * 3);
      try { return await fn(7); } finally { fn[Symbol.dispose](); }
    },
    forwardedTarget: async ({ MATHS }) => {
      const remote = await MATHS.forward(new Accumulator());
      try { return [await remote.add(2), await remote.add(5)]; } finally { remote[Symbol.dispose](); }
    },
    forged: ({ MATHS }) => MATHS.forward({ $rpc: 1 }, () => 7),
    callback: ({ MATHS }) => MATHS.echo(() => 1),
    shout: ({ MATHS }) => MATHS.shout(new Response('héllo').body),
    same: async ({ MATHS }) => new Response(await MATHS.same(new Response('x'.repeat(300000)).body)).text().then((all) => all.length),
    report: async ({ MATHS }) => {
      const response = await MATHS.report('Ada');
      return [response.status, response.headers.get('content-type'), await response.text()];
    },
    fail: ({ MATHS }) => MATHS.fail(),
    crash: ({ MATHS }) => MATHS.crash(),
    missing: ({ MATHS }) => MATHS.whoami(),
    env: ({ MATHS }) => MATHS.env,
    objectFetch: ({ COUNTERS }) => COUNTERS.get(COUNTERS.idFromName('x')).fetch('http://c.test/').then((reply) => reply.text()),
    fetch: async ({ MATHS }) => (await MATHS.fetch('http://maths.test/add')).json(),
    whoami: ({ ADMIN }) => ADMIN.whoami({ role: 'owner' }),
    adminAdd: ({ ADMIN }) => ADMIN.add(1, 2),
    adminFetch: ({ ADMIN }) => ADMIN.fetch('http://admin.test/').then(({ status }) => status),
    count: async ({ COUNTERS }) => {
      const counter = COUNTERS.get(COUNTERS.idFromName('from-js'));
      const counts = await Promise.all([1, 1, 1, 1, 1].map((by) => counter.increment(by)));
      return [counts.map(({ count }) => count).sort(), (await counter.increment(10)).count, await (await counter.fetch('http://c.test/')).text()];
    },
    noted: ({ MATHS }) => MATHS.noted('rpc'),
    notedFailed: ({ MATHS }) => MATHS.noted('failed'),
    download: async ({ MATHS, LOG }) => {
      const reader = (await MATHS.download()).getReader(), read = async () => new TextDecoder().decode((await reader.read()).value);
      const first = await read();
      await fetch(LOG + 'release');
      return [first, await read(), (await reader.read()).done];
    },
    // These two leave while the Rattle Worker waits for the log server.
    leaveFetch: async ({ MATHS, LOG }) => {
      const client = new AbortController(), reply = MATHS.fetch('http://maths.test/slow', { signal: client.signal });
      await Promise.race([reply, fetch(LOG + 'arrived/hold-fetch')]);
      client.abort();
      return reply.then(() => 'an answer', ({ name }) => name);
    },
    leaveCall: async ({ MATHS, LOG }) => {
      const call = MATHS.slow();
      call.catch(() => {});
      await Promise.race([call, fetch(LOG + 'arrived/hold-call')]);
      return 'left';
    },
    objectMissing: ({ COUNTERS }) => COUNTERS.get(COUNTERS.idFromName('from-js')).add(1),
  };
  export default {
    async fetch(request, env) {
      if (request.headers.has('direct')) return env.MATHS.fetch(request);
      try {
        return Response.json({ gives: await calls[new URL(request.url).pathname.slice(1)](env) });
      } catch (error) {
        return Response.json({ throws: error.message });
      }
    },
  };`;
let workers, rattle;

// The log server. A test waits for a note to arrive, and may hold back its answer.
const notes = new Map(), release = Promise.withResolvers();
const noteOf = (what) => {
  if (!notes.has(what)) notes.set(what, { arrived: Promise.withResolvers(), answer: Promise.withResolvers() });
  return notes.get(what);
};
const order = [], allCancelled = Promise.withResolvers();
let cancelled = 0;
// A real server, as Miniflare doesn't tell a stand-in when its caller goes away.
const logServer = createServer(async (request, response) => {
  const what = request.url.slice(1);
  if (what === 'release') release.resolve();
  else if (what.startsWith('arrived/')) await noteOf(what.slice(8)).arrived.promise;
  else if (what === 'parts') {
    response.write('one');
    await release.promise;
    response.write('two');
  } else if (what === 'open') {
    // Never ends, unless it is cancelled.
    response.on('close', () => { if (++cancelled === 8) allCancelled.resolve(); });
    response.write('one');
    return;
  } else {
    order.push(what);
    noteOf(what).arrived.resolve();
    await noteOf(what).answer.promise;
  }
  response.end();
});

// The caller, and the Rattle Worker of these modules.
async function serve(root, modules) {
  const compatibilityDate = '2026-12-17';
  const admin = (role) => ({ name: 'rattle', entrypoint: 'Admin', props: { role } });
  const both = new Miniflare(convertV4MiniflareOptions({
    cf: {},
    workers: [
      {
        name: 'caller',
        bindings: { LOG: `http://127.0.0.1:${logServer.address().port}/` },
        modules: [{ type: 'ESModule', path: 'caller.mjs', contents: caller }],
        compatibilityDate,
        serviceBindings: { MATHS: 'rattle', ADMIN: admin('guest') },
        durableObjects: { COUNTERS: { className: 'Counter', scriptName: 'rattle', useSQLite: true } },
      },
      {
        name: 'rattle',
        bindings: { LOG: `http://127.0.0.1:${logServer.address().port}/` },
        modulesRoot: root,
        modules: modules.map(([type, name]) => ({ type, path: join(root, name) })),
        compatibilityDate,
        serviceBindings: { MATHS: 'rattle', ADMIN: admin('owner') },
        durableObjects: { COUNTERS: { className: 'Counter', useSQLite: true } },
      },
    ],
  }));
  await both.ready;
  return both;
}

before(async () => {
  logServer.listen(0, '127.0.0.1');
  await once(logServer, 'listening');
  workers = await serve(build, [['ESModule', 'shim.mjs'], ['ESModule', 'host.mjs'], ['CompiledWasm', 'app.wasm']]);
  rattle = await workers.getWorker('rattle');
});
after(async () => {
  await workers?.dispose();
  logServer.close();
  logServer.closeAllConnections();
});

const js = async (name, all = workers) => (await all.dispatchFetch(`http://caller.test/${name}`)).json();
const ask = async (path, options) => {
  const reply = await rattle.fetch(`http://rattle.test${path}`, options);
  return [reply.status, await reply.text()];
};

test('a Rattle binding call preserves nested binary data across two RPC hops', async () => {
  assert.deepEqual(await js('relay'), { gives: ['α', [true, [0, 255]], [true, [2, 3]], [false, [4, 5]], [true, []]] });
  assert.deepEqual(await js('relayPlain'), { gives: [{ label: 'plain', numbers: [1, 2] }] });
});

test('JavaScript calls methods with numbers, bytes and nested values', async () => {
  assert.deepEqual(await js('add'), { gives: 5 });
  assert.deepEqual(await js('reverse'), { gives: [true, [255, 2, 1]] });
  assert.deepEqual(await js('echo'), {
    gives: { values: [{ file: { $bytes: 0 }, 'né': [true, null, 1.5] }, { $date: 5 }, null, { a: 1 }], file: 3 },
  });
  assert.deepEqual(await js('bare'), { gives: { values: [], file: null } });
});

test('RPC results keep nested bytes and empty buffers as Uint8Arrays', async () => {
  assert.deepEqual(await js('bundle'), { gives: ['café', [true, [0, 255, 42]], [true, [8, 9]], [true, []]] });
  assert.deepEqual(await js('literal'), { gives: [{ $bytes: 0, label: 'plain' }, { $date: 5 }, { $stream: 0 }] });
});

test('RPC results reject missing blobs and nonnumeric byte indexes', async () => {
  for (const name of ['missingBlob', 'invalidBlob']) {
    assert.deepEqual(await js(name), { throws: 'invalid $bytes index in RPC result' });
  }
});

test('streams and responses go through', async () => {
  assert.deepEqual(await js('shout'), { gives: { ...new TextEncoder().encode('HÉLLO') } });
  assert.deepEqual(await js('same'), { gives: 300000 });
  assert.deepEqual(await js('report'), { gives: [200, 'text/plain', 'Ada: all well'] });
});

test('forwards RPC functions and targets only from the selected argument', async () => {
  assert.deepEqual(await js('forwardedCallback'), { gives: 21 });
  assert.deepEqual(await js('forwardedTarget'), { gives: [2, 7] });
  assert.deepEqual(await js('forged'), { throws: 'no RPC reference at this argument index' });
});

test('errors reach the caller', async (t) => {
  assert.deepEqual(await js('wrong'), { throws: 'argument 1 has to be an integer' });
  assert.deepEqual(await js('fail'), { throws: 'out of paper' });
  assert.deepEqual(await js('crash'), { throws: 'default has no method crash' });
  const crashing = await serve(fixture, [['ESModule', 'shim.mjs'], ['ESModule', 'host.mjs'], ['CompiledWasm', 'app.wasm']]);
  t.after(() => crashing.dispose());
  assert.deepEqual(await js('crash', crashing), { throws: 'the program panicked' });
  assert.deepEqual(await js('add', crashing), { gives: 5 });
  assert.deepEqual(await js('missing'), { throws: 'default has no method whoami' });
  assert.deepEqual(await js('callback'), { throws: 'a Rattle Worker takes only data, bytes and streams as arguments' });
  assert.deepEqual(await js('add'), { gives: 5 });
});

test('an entrypoint has only its own methods, and the props of the binding', async () => {
  assert.deepEqual(await js('whoami'), { gives: { role: 'guest' } });
  assert.deepEqual(await js('adminAdd'), { throws: 'Admin has no method add' });
  assert.match((await js('adminFetch')).throws, /fetch/);
  assert.match((await js('env')).throws, /does not implement/);
});

test('an entrypoint with methods still takes requests and other events', async () => {
  assert.deepEqual(await js('fetch'), { gives: 42 });
  assert.equal((await rattle.scheduled({ cron: '0 * * * *' })).outcome, 'ok');
  assert.notEqual((await rattle.scheduled({ cron: 'bad' })).outcome, 'ok');
});

test('a Durable Object has methods, and keeps its count', async () => {
  assert.deepEqual(await js('count'), { gives: [[1, 2, 3, 4, 5], 15, 'a counter'] });
  assert.deepEqual(await js('objectMissing'), { throws: 'Counter has no method add' });
});

test('Rattle calls the methods', async () => {
  assert.deepEqual(await ask('/add'), [200, '42']);
  assert.deepEqual(await ask('/reverse', { method: 'POST', body: 'abc' }), [200, '"cba"']);
  assert.deepEqual(await ask('/fail'), [500, 'out of paper']);
  assert.deepEqual(await ask('/whoami'), [200, '{"role":"owner"}']);
  assert.deepEqual(await ask('/count'), [200, '{"name":"from-rattle","count":2}']);
});

test('a stream that is still arriving outlives the call', async () => {
  assert.deepEqual(await js('download'), { gives: ['one', 'two', true] });
});

test('a caller does not wait for the work after a method, which an error does not stop', async () => {
  assert.deepEqual(await js('noted'), { gives: true });
  await noteOf('rpc').arrived.promise;
  noteOf('rpc').answer.resolve();
  assert.deepEqual(await js('notedFailed'), { throws: 'failed, but noted' });
  await noteOf('failed').arrived.promise;
  noteOf('failed').answer.resolve();
});

test('all the work after a response runs, in order, whatever fails', async () => {
  assert.deepEqual(await ask('/notes'), [200, 'all']);
  for (const what of ['first', 'second', 'third']) {
    await noteOf(what).arrived.promise;
    noteOf(what).answer.resolve();
  }
  assert.deepEqual(order.filter((what) => ['first', 'second', 'third'].includes(what)), ['first', 'second', 'third']);
  // The cron's own work after it is lost too, which doesn't fail the cron.
  assert.equal((await rattle.scheduled({ cron: '0 * * * *' })).outcome, 'ok');
});

test('a caller that leaves before the answer does not stop work that was asked for', async () => {
  for (const [name, gives, what] of [['leaveFetch', 'AbortError', 'fetch'], ['leaveCall', 'left', 'call']]) {
    assert.deepEqual(await js(name), { gives });
    // Without `wait_until`, the program would have been cancelled by now, and would never go on from here.
    noteOf(`hold-${what}`).answer.resolve();
    await noteOf(`after-${what}`).arrived.promise;
    noteOf(`after-${what}`).answer.resolve();
  }
});

test('a client that leaves in the middle of a body does not stop the work after it', async () => {
  const client = new AbortController();
  const reply = await fetch(new URL('/endless', await workers.ready), { headers: { direct: '1' }, signal: client.signal });
  await reply.body.getReader().read();
  client.abort();
  await noteOf('after-endless').arrived.promise;
  noteOf('after-endless').answer.resolve();
});

test('cancelled streams free their connections', async () => {
  assert.deepEqual(await ask('/heads'), [200, 'eight']);
  await allCancelled.promise;
});

test('in dev, callers of code that does not compile get the message', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rattle-cloudflare-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'main.rs'), 'fn main() { missing(); }\n');
  const names = ['--entrypoint', 'default', '--entrypoint', 'Admin', '--object', 'Counter'];
  const program = fileURLToPath(new URL('../bin/rattle-cloudflare.mjs', import.meta.url));
  const built = spawnSync(process.execPath, [program, 'build', join(folder, 'main.rs'), '--out', join(folder, 'build'), ...names],
    { encoding: 'utf8', env: { ...process.env, WRANGLER_COMMAND: 'dev' } });
  assert.equal(built.status, 0, built.stderr);
  const refusing = await serve(join(folder, 'build'), [['ESModule', 'shim.mjs']]);
  t.after(() => refusing.dispose());
  for (const name of ['add', 'whoami', 'count']) assert.match((await js(name, refusing)).throws, /doesn't compile[^]*`missing`/, name);
  assert.match((await js('objectFetch', refusing)).gives, /doesn't compile[^]*`missing`/);
});
