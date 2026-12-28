// Runs the platform example in workerd, through Miniflare. AI and the dispatch namespace are stand-ins, called through
// Cloudflare's own RPC. Each test uses keys of its own.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const build = fileURLToPath(new URL('../examples/platform/build/', import.meta.url));
const standIns = `
  import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
  class Gateway extends RpcTarget {
    constructor(id) { super(); this.id = id; }
    getUrl(provider) { return 'https://gateway.example/' + this.id + '/' + provider; }
    run(request) { return Response.json({ via: this.id, provider: request.provider }); }
  }
  export class Ai extends WorkerEntrypoint {
    run(model, input, options) {
      if (input.stream) return new Response('data: one\\n\\ndata: two\\n\\n').body;
      return { model, input, options, big: 12345678901234567890n, nothing: undefined };
    }
    gateway(id) { return new Gateway(id); }
    reverse(bytes) { return new Uint8Array(bytes).reverse(); }
  }
  export class Tenants extends WorkerEntrypoint {
    get(name) { return new Tenant(name); }
  }
  class Tenant extends RpcTarget {
    constructor(name) { super(); this.name = name; }
    fetch(url) { return new Response('tenant ' + this.name + ' got ' + url); }
  }
  export default { fetch: (request) => new Response('asset ' + new URL(request.url).pathname) };`;
const slow = Promise.withResolvers();
let worker, seen, main, folder;

before(async () => {
  folder = mkdtempSync(join(tmpdir(), 'rattle-cloudflare-'));
  worker = new Miniflare(convertV4MiniflareOptions({
    unsafeTriggerHandlers: true,
    workflowsPersist: join(folder, 'workflows'),
    workers: [{
      name: 'main',
      modulesRoot: build,
      modules: [
        { type: 'ESModule', path: `${build}shim.mjs` },
        { type: 'ESModule', path: `${build}host.mjs` },
        { type: 'CompiledWasm', path: `${build}app.wasm` },
      ],
      compatibilityDate: '2026-12-17',
      workerLoaders: { LOADER: {} },
      kvNamespaces: ['SEEN'],
      bindings: { VERSION: { id: 'v1' } },
      ratelimits: { LIMIT: { namespace_id: '1', simple: { limit: 2, period: 60 } } },
      analyticsEngineDatasets: { POINTS: { dataset: 'points' } },
      workflows: { ORDERS: { name: 'orders', className: 'Order' } },
      serviceBindings: {
        AI: { name: 'stand-ins', entrypoint: 'Ai' },
        TENANTS: { name: 'stand-ins', entrypoint: 'Tenants' },
        ASSETS: { name: 'stand-ins' },
      },
      // The second half comes only once the test has the first.
      outboundService: () => new Response(new ReadableStream({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('first;'));
          await slow.promise;
          controller.enqueue(new TextEncoder().encode('second'));
          controller.close();
        },
      })),
    }, {
      name: 'forwarder', modules: true, compatibilityDate: '2026-12-17', serviceBindings: { BACKEND: 'main' },
      script: `export default {
        async fetch(request, env) {
          const socket = env.BACKEND.connect('echo:1234', { allowHalfOpen: true });
          const writer = socket.writable.getWriter();
          const reader = socket.readable.getReader();
          const bytes = new Uint8Array(await request.arrayBuffer());
          await writer.write(bytes);
          const result = new Uint8Array(bytes.length);
          let offset = 0;
          while (offset < bytes.length) {
            const { value, done } = await reader.read();
            if (done) throw new Error('connection closed before echo');
            result.set(value, offset);
            offset += value.length;
          }
          await writer.close();
          return new Response(result);
        }
      }`,
    }, {
      name: 'producer', modules: true, compatibilityDate: '2026-12-17', streamingTails: ['main'],
      script: 'export default { fetch: () => new Response("produced") };',
    }, { name: 'stand-ins', modules: true, script: standIns, tails: ['main'], compatibilityDate: '2026-12-17' }],
  }));
  await worker.ready;
  seen = await worker.getKVNamespace('SEEN', 'main');
  main = await worker.getWorker('main');
});
after(async () => {
  await worker?.dispose();
  rmSync(folder, { recursive: true, force: true });
});

const ask = (path, options) => worker.dispatchFetch(`http://worker.test${path}`, options);
const say = async (path, options) => {
  const reply = await ask(path, options);
  return [reply.status, await reply.text()];
};
const post = (body) => ({ method: 'POST', body });

test('loads a child Worker with no inherited KV binding', async () => {
  const bytes = new Uint8Array([128, 1, 0, 255, 9]);
  const reply = await ask('/child', post(bytes));
  assert.equal(reply.status, 201);
  assert.equal(reply.headers.get('x-visibility'), 'isolated');
  assert.deepEqual(new Uint8Array(await reply.arrayBuffer()), bytes);
});

test('rewrites streamed HTML and escapes replacement text', async () => {
  const html = '<h1>Old <i>title</i></h1><section class="draft">hidden</section><p>café 🐍</p><h1>Again</h1>';
  const reply = await ask('/html', post(html));
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('content-type'), 'text/html; charset=utf-8');
  const title = '<h1>Rattle &lt;Workers&gt; &amp; friends</h1>';
  assert.equal(await reply.text(), title + '<p>café 🐍</p>' + title);
});

test('reads and writes JSON', async () => {
  const same = ['{"a":[1,-2.50e+3,true,false,null,{}],"b":{"c":"x"},"d":[]}', '"\\u0001\\"\\\\\\n/é😀"', '12345678901234567890', '0'];
  for (const json of same) assert.deepEqual(await say('/json', post(json)), [200, json]);
  assert.deepEqual(await say('/json', post(' { "a" : "\\ud83d\\ude00\\u00e9\\/\\t\\ud800" } ')), [200, '{"a":"😀é/\\u0009�"}']);
  const wrong = ['', '{', '[1,]', '{"a"}', '{"a":1,}', '01', '1.', '.5', '-', 'nul', '"a', '"\\x"', '"\\u12g4"', '"\n"', '1 2', '[1 2]', '\u0000'];
  for (const json of wrong) {
    const [status, text] = await say('/json', post(json));
    assert.equal(status, 500, json);
    assert.match(text, /^not JSON, at byte \d+$/);
  }
  assert.deepEqual(await say('/json', post('['.repeat(5000))), [500, 'this JSON is nested too deeply']);
});

test('reads a large request in parts', async () => {
  assert.deepEqual(await say('/count', post(new Uint8Array(20_000_000))), [200, '20000000 true']);
  assert.deepEqual(await say('/count', { method: 'POST' }), [200, '0 false']);
});

test('passes a request on as the response', async () => {
  const body = Uint8Array.from({ length: 300_000 }, (_, index) => index * 7);
  const reply = await ask('/echo', post(body));
  assert.deepEqual(new Uint8Array(await reply.arrayBuffer()), body);
});

test('writes a response in parts, and breaks it off after an error', async () => {
  assert.deepEqual(await say('/written'), [200, 'line 0\nline 1\nline 2\n']);
  await assert.rejects(async () => (await ask('/broken')).text());
});

test('passes on the start of a response before its end has come', async () => {
  const reader = (await ask('/proxy')).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'first;');
  slow.resolve();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'second');
  assert.equal((await reader.read()).done, true);
});

test('runs a model, through a gateway and as a stream', async () => {
  const [status, text] = await say('/ai', post('héllo "you"'));
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(text), {
    model: '@cf/test/echo', input: { prompt: 'héllo "you"' }, options: { gateway: { id: 'trial' } }, big: '12345678901234567890',
  });
  const reply = await ask('/ai-stream');
  assert.equal(reply.headers.get('content-type'), 'text/event-stream');
  assert.equal(await reply.text(), 'data: one\n\ndata: two\n\n');
  assert.deepEqual(await say('/gateway'), [200, '["https://gateway.example/trial/openai",{"via":"trial","provider":"workers-ai"}]']);
});

test('gives bytes to a binding, and takes them', async () => {
  const reply = await ask('/bytes', post(new Uint8Array([0, 128, 255])));
  assert.deepEqual([...new Uint8Array(await reply.arrayBuffer())], [255, 128, 0]);
});

test('says when a binding or its method is not there', async () => {
  assert.deepEqual(await say('/no-method'), [500, 'LIMIT has no method nothing']);
  assert.deepEqual(await say('/no-binding'), [500, 'no binding named toString']);
});

test('calls the other bindings', async () => {
  assert.deepEqual(await say('/version'), [200, '"v1"']);
  assert.deepEqual(await say('/point'), [200, 'null']);
  assert.deepEqual(await say('/asset'), [200, 'asset /hello.txt']);
  assert.deepEqual(await say('/dispatch'), [200, 'tenant one got http://worker.test/dispatch']);
  assert.deepEqual(await say('/cache'), [200, 'false kept true']);
});

test('limits a rate', async () => {
  const all = [];
  for (let index = 0; index < 5; index++) all.push((await say('/limit'))[1]);
  // A new minute may begin once on the way, which allows two more.
  assert.equal(all[0], 'allowed');
  assert.ok(all.includes('over'), String(all));
});

test('echoes bytes through an inbound service binding connection', async () => {
  const forwarder = await worker.getWorker('forwarder');
  const bytes = new Uint8Array([0, 255, 123, 128, 14, 0]);
  const reply = await forwarder.fetch('https://forward.test/', post(bytes));
  assert.equal(reply.status, 200);
  assert.deepEqual(new Uint8Array(await reply.arrayBuffer()), bytes);
});

test('talks over TCP', async () => {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let heard = '';
    socket.on('data', (part) => { heard += part; });
    socket.on('end', () => socket.end(`heard ${heard}`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    assert.deepEqual(await say('/tcp', post(`127.0.0.1:${server.address().port}`)), [200, 'heard ping']);
  } finally {
    server.close();
  }
});

test('holds a WebSocket without a Durable Object', async () => {
  const { status, webSocket } = await ask('/socket', { headers: { upgrade: 'websocket' } });
  assert.equal(status, 101);
  const messages = [], waiting = [];
  webSocket.addEventListener('message', ({ data }) => (waiting.length > 0 ? waiting.shift()(data) : messages.push(data)));
  const next = () => (messages.length > 0 ? messages.shift() : new Promise((resolve) => { waiting.push(resolve); }));
  const closed = new Promise((resolve) => { webSocket.addEventListener('close', ({ code }) => resolve(code)); });
  webSocket.accept();
  webSocket.send('one');
  webSocket.send('two');
  assert.equal(await next(), 'you said one');
  assert.equal(await next(), 'you said two');
  webSocket.send(new Uint8Array([1, 255]));
  assert.deepEqual([...new Uint8Array(await next())], [1, 255]);
  webSocket.send('bye');
  assert.equal(await closed, 3000);
});

// Waits for something that happens in the background, up to a deadline.
async function eventually(look, found) {
  let value;
  for (const end = performance.now() + 40_000; performance.now() < end;) {
    value = await look();
    if (found(value)) return value;
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  throw new Error(`this never came; the last was ${JSON.stringify(value)}`);
}
const statusOf = async (id) => JSON.parse((await say(`/orders/${id}`))[1]);

test('takes an email, and rejects one', async () => {
  const send = (from, to) => ask(`/cdn-cgi/local/email?from=${from}&to=${to}`,
    post(`From: <${from}>\r\nTo: <${to}>\r\nMessage-ID: <1@example.com>\r\nSubject: hi\r\n\r\nhéllo\r\n`));
  assert.equal((await send('ada@example.com', 'bob@example.com')).status, 200);
  assert.match(await seen.get('email:bob@example.com'), /Subject: hi\r\n\r\nhéllo\r\n$/);
  assert.match(await (await send('spam@example.com', 'eve@example.com')).text(), /no spam/);
  assert.equal(await seen.get('email:eve@example.com'), null);
});

test('receives onset and outcome from a streaming tail producer', async () => {
  const producer = await worker.getWorker('producer');
  assert.equal(await (await producer.fetch('https://producer.test/')).text(), 'produced');
  const onset = await eventually(() => seen.get('trace:onset'), (value) => value !== null);
  assert.ok(onset.length > 0);
  assert.equal(await eventually(() => seen.get('trace:outcome'), (value) => value !== null), onset);
});

test("takes another Worker's trace events", async () => {
  await say('/asset');
  assert.match(await eventually(() => seen.get('tail'), (script) => script !== null), /^"?\S+$/);
});

test('a Workflow retries a step, waits for an event, and gives its output', async () => {
  assert.deepEqual(await say('/orders/one', post('{"sku":"a"}')), [201, 'one']);
  await eventually(() => seen.get('tries:one'), (tries) => tries === 'xx');
  assert.deepEqual(await say('/orders/one', { method: 'PUT', body: '{"cents":500}' }), [200, 'sent']);
  const { status, output } = await eventually(() => statusOf('one'), (now) => now.status === 'complete' || now.status === 'errored');
  assert.equal(status, 'complete');
  assert.deepEqual(output, { item: { sku: 'a' }, reserved: 'reserved on try 2', paid: { cents: 500 } });
  assert.equal(await seen.get('tries:one'), 'xx');
});

test('a Workflow compensates an earlier step after downstream failure', async () => {
  assert.deepEqual(await say('/orders/cancelled', post('{"refuse":true}')), [201, 'cancelled']);
  const receipt = await eventually(() => seen.get('released:cancelled'), (value) => value !== null);
  assert.equal(receipt, 'receipt:cancelled');
  const now = await eventually(() => statusOf('cancelled'), ({ status }) => status === 'errored');
  assert.match(now.error.message, /NonRetryableError|refused/);
});

test('a Workflow fails at once when a step says to stop', async () => {
  await say('/orders/two', post('{"refuse":true}'));
  const now = await eventually(() => statusOf('two'), ({ status }) => status === 'complete' || status === 'errored');
  assert.equal(now.status, 'errored');
  assert.match(now.error.message, /NonRetryableError|refused/);
});
