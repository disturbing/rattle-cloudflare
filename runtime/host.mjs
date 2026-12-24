// Runs a Rattle program once for each event (a request, a cron, a batch of messages), in an instance as good as new.
//
// The program talks to this host over descriptor 3: it writes one call, then reads one reply. A read
// waits for the reply's promise, with the WebAssembly stack suspended (JSPI), so Rattle code just blocks.
//
//   call:  u32 size of what follows, u8 operation, fields
//   reply: u32 size of what follows, u8 status (0 ok, 1 absent, 2 error with a message), fields
//   field: u32 size, bytes.  Integers are little-endian.

// JSPI came with this release. Cloudflare's own servers are always newer; an old local install may not be.
// package.json and the README state it too, and test/minimum.test.mjs runs exactly this one.
export const MINIMUM_WORKERD = '1.20250521.0';
if (typeof WebAssembly.Suspending !== 'function') {
  throw new Error(`rattle-cloudflare needs workerd ${MINIMUM_WORKERD} or later: this one has no WebAssembly.Suspending (JSPI)`);
}

const CHANNEL = 3;
const ENOSYS = 38n, EBADF = 9n;
const MOST_CALL_BYTES = 32 * 1024 * 1024;
const encoder = new TextEncoder(), decoder = new TextDecoder();
const OK = 0, ABSENT = 1, FAILED = 2;

class Exit extends Error {
  constructor(status) { super(`exited with status ${status}`); this.status = status; }
}

function encodeReply(status, fields) {
  const parts = fields.map((field) => (typeof field === 'string' ? encoder.encode(field) : field));
  const size = 1 + parts.reduce((sum, part) => sum + 4 + part.length, 0);
  const bytes = new Uint8Array(4 + size), view = new DataView(bytes.buffer);
  view.setUint32(0, size, true);
  bytes[4] = status;
  let at = 5;
  for (const part of parts) {
    view.setUint32(at, part.length, true);
    bytes.set(part, at + 4);
    at += 4 + part.length;
  }
  return bytes;
}

function decodeCall(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), fields = [];
  for (let at = 5; at < bytes.length;) {
    const size = view.getUint32(at, true);
    if (at + 4 + size > bytes.length) throw new Error('a field runs past the end of its call');
    fields.push(bytes.slice(at + 4, at + 4 + size));
    at += 4 + size;
  }
  return { operation: bytes[4], fields };
}

const flat = (headers) => [...headers].flat();
const text = (bytes) => decoder.decode(bytes);

function headersFrom(fields) {
  const headers = new Headers();
  for (let at = 0; at + 1 < fields.length; at += 2) headers.append(text(fields[at]), text(fields[at + 1]));
  return headers;
}

function binding(env, name, method) {
  const found = env[name];
  if (typeof found?.[method] !== 'function') throw new Error(`no binding named ${name} has ${method}`);
  return found;
}

const incoming = async (request) =>
  [request.method, request.url, new Uint8Array(await request.arrayBuffer()), ...flat(request.headers)];

const outgoing = ([method, url, body, ...headers]) =>
  [text(url), { method: text(method), headers: headersFrom(headers), body: body.length > 0 ? body : undefined }];

// A reply that opens a WebSocket is kept, for the program to answer with: it only sees the status 101.
const received = async (state, reply) => {
  if (reply.webSocket) state.socket = reply.webSocket;
  return [OK, [String(reply.status), new Uint8Array(await reply.arrayBuffer()), ...flat(reply.headers)]];
};

function inObject({ storage }) {
  if (!storage) throw new Error('only a Durable Object has this storage');
  return storage;
}

function socketsOf({ context, storage }, tag) {
  if (!storage) throw new Error('only a Durable Object has WebSockets');
  return context.getWebSockets(tag);
}

function socketOf(state, id) {
  const [socket] = socketsOf(state, `id:${text(id)}`);
  if (!socket) throw new Error('this WebSocket is closed');
  return socket;
}

// What a WebSocket keeps while its object sleeps: its id, and the program's own bytes.
const keep = (socket, id, data) => socket.serializeAttachment({ id, data });
const kept = (socket) => socket.deserializeAttachment();

// Each takes the call's fields, and gives the reply's status and fields.
const operations = {
  // The event that the program was started for: its kind, then what that kind has.
  0: async ({ event }) => [OK, await event()],
  // The response: status, body, then header names and values.
  1: async (state, [status, body, ...headers]) => {
    if (state.response) throw new Error('the program has already responded');
    const code = Number(text(status));
    const bare = code === 101 || code === 204 || code === 205 || code === 304;
    if (code === 101 && !state.socket) throw new Error('a 101 response needs a WebSocket');
    state.response = new Response(bare ? null : body, {
      status: code, headers: headersFrom(headers), ...(code === 101 && { webSocket: state.socket }),
    });
    state.responded?.();
    return [OK, []];
  },
  2: async ({ env }, [name, key]) => {
    const value = await binding(env, text(name), 'get').get(text(key), 'arrayBuffer');
    return value === null ? [ABSENT, []] : [OK, [new Uint8Array(value)]];
  },
  3: async ({ env }, [name, key, value]) => {
    await binding(env, text(name), 'put').put(text(key), value);
    return [OK, []];
  },
  4: async ({ env }, [name, key]) => {
    await binding(env, text(name), 'delete').delete(text(key));
    return [OK, []];
  },
  // An outgoing request: method, URL, body, headers. The reply is as a response: status, body, headers.
  5: async (state, fields) => received(state, await fetch(...outgoing(fields))),
};

// A D1 value: a tag, then an i64, an f64, text or bytes.
const NULL = 0, INTEGER = 1, REAL = 2, TEXT = 3, BLOB = 4;

function decodeValue(field) {
  const view = new DataView(field.buffer, field.byteOffset, field.length);
  switch (field[0]) {
    case NULL: return null;
    case INTEGER: {
      const value = view.getBigInt64(1, true), number = Number(value);
      // D1 takes only numbers, so a larger integer would be stored as another one.
      if (!Number.isSafeInteger(number)) throw new Error(`D1 can't hold the integer ${value} exactly`);
      return number;
    }
    case REAL: return view.getFloat64(1, true);
    case TEXT: return text(field.subarray(1));
    case BLOB: return field.slice(1).buffer;
    default: throw new Error(`a D1 value with the tag ${field[0]}`);
  }
}

function encodeValue(value) {
  if (value === null || value === undefined) return new Uint8Array([NULL]);
  if (typeof value === 'number') {
    const field = new Uint8Array(9), view = new DataView(field.buffer), whole = Number.isSafeInteger(value);
    field[0] = whole ? INTEGER : REAL;
    if (whole) view.setBigInt64(1, BigInt(value), true);
    else view.setFloat64(1, value, true);
    return field;
  }
  const [tag, bytes] = typeof value === 'string' ? [TEXT, encoder.encode(value)] : [BLOB, new Uint8Array(value)];
  const field = new Uint8Array(1 + bytes.length);
  field[0] = tag;
  field.set(bytes, 1);
  return field;
}

const statement = (env, [name, sql, ...values]) =>
  binding(env, text(name), 'prepare').prepare(text(sql)).bind(...values.map(decodeValue));

Object.assign(operations, {
  // A variable or a secret, by name. One that is JSON is given as its text.
  6: async ({ env }, [name]) => {
    const value = Object.hasOwn(env, text(name)) ? env[text(name)] : undefined;
    if (value === undefined) return [ABSENT, []];
    if (typeof value === 'string') return [OK, [value]];
    const isJson = value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.getPrototypeOf(value) === Object.prototype;
    if (!isJson) throw new Error(`${text(name)} is a binding, not a variable`);
    return [OK, [JSON.stringify(value)]];
  },
  // R2. An object: its bytes, then its content type, which may be empty. Of a range, only those bytes.
  7: async ({ env }, [name, key, offset, length]) => {
    const range = offset && { offset: Number(text(offset)), length: Number(text(length)) };
    const object = await binding(env, text(name), 'head').get(text(key), { range });
    if (object === null) return [ABSENT, []];
    return [OK, [new Uint8Array(await object.arrayBuffer()), object.httpMetadata?.contentType ?? '']];
  },
  8: async ({ env }, [name, key, value, type]) => {
    const httpMetadata = type.length > 0 ? { contentType: text(type) } : undefined;
    await binding(env, text(name), 'head').put(text(key), value, { httpMetadata });
    return [OK, []];
  },
  9: async ({ env }, [name, key]) => {
    await binding(env, text(name), 'head').delete(text(key));
    return [OK, []];
  },
  // D1. A query's rows: how many columns, their names, then each row's values.
  10: async ({ env }, fields) => {
    const [names, ...rows] = await statement(env, fields).raw({ columnNames: true });
    return [OK, [String(names?.length ?? 0), ...(names ?? []), ...rows.flatMap((row) => row.map(encodeValue))]];
  },
  // A statement that gives no rows: how many it changed.
  11: async ({ env }, fields) => [OK, [String((await statement(env, fields).run()).meta.changes)]],
  // A request to another Worker, and one to the Durable Object of a name.
  12: async (state, [name, ...request]) =>
    received(state, await binding(state.env, text(name), 'fetch').fetch(...outgoing(request))),
  13: async (state, [name, object, ...request]) => {
    const objects = binding(state.env, text(name), 'idFromName');
    return received(state, await objects.get(objects.idFromName(text(object))).fetch(...outgoing(request)));
  },
  // A Durable Object's own storage: get, put, delete, SQL, and its alarm (milliseconds since 1970).
  14: async (state, [key]) => {
    const value = await inObject(state).get(text(key));
    return value === undefined ? [ABSENT, []] : [OK, [new Uint8Array(value)]];
  },
  15: async (state, [key, value]) => {
    await inObject(state).put(text(key), value.buffer);
    return [OK, []];
  },
  16: async (state, [key]) => {
    await inObject(state).delete(text(key));
    return [OK, []];
  },
  17: async (state, [sql, ...values]) => {
    const cursor = inObject(state).sql.exec(text(sql), ...values.map(decodeValue));
    const rows = [...cursor.raw()], names = cursor.columnNames;
    return [OK, [String(names.length), ...names, ...rows.flatMap((row) => row.map(encodeValue))]];
  },
  18: async (state, [time]) => {
    await inObject(state).setAlarm(Number(text(time)));
    return [OK, []];
  },
  // Queues: send a message, and ask for one of this batch again, after some seconds.
  19: async ({ env }, [name, type, body]) => {
    const isText = text(type) === 'text';
    await binding(env, text(name), 'sendBatch').send(isText ? text(body) : body, { contentType: isText ? 'text' : 'bytes' });
    return [OK, []];
  },
  20: async ({ messages }, [index, seconds]) => {
    const message = messages?.[Number(text(index))];
    if (!message) throw new Error('this event has no such message');
    message.retry({ delaySeconds: Number(text(seconds)) });
    return [OK, []];
  },
  // Several calls at the same time. Each field is a whole call, and each of the reply's a whole reply.
  21: async (state, calls) => [OK, await Promise.all(calls.map((call) => perform(state, call)))],
  // WebSockets of a Durable Object: accept the request's, with a tag; send; list by tag; close; and its own bytes.
  23: async (state, [tag]) => {
    socketsOf(state);
    const { 0: client, 1: server } = new WebSocketPair(), id = crypto.randomUUID();
    state.context.acceptWebSocket(server, [`id:${id}`, `tag:${text(tag)}`]);
    keep(server, id, new Uint8Array(0));
    state.socket = client;
    return [OK, [id]];
  },
  24: async (state, [id, type, data]) => {
    socketOf(state, id).send(text(type) === 'text' ? text(data) : data);
    return [OK, []];
  },
  25: async (state, [tag]) => [OK, socketsOf(state, `tag:${text(tag)}`).map((socket) => kept(socket).id)],
  26: async (state, [id, code, reason]) => {
    socketOf(state, id).close(Number(text(code)), text(reason));
    return [OK, []];
  },
  27: async (state, [id]) => [OK, [kept(socketOf(state, id)).data]],
  28: async (state, [id, data]) => {
    keep(socketOf(state, id), text(id), data);
    return [OK, []];
  },
  // Lists of keys, in KV and in R2: a cursor for the rest, empty at the end, and then the keys.
  29: async ({ env }, [name, prefix, cursor]) => {
    const found = await binding(env, text(name), 'getWithMetadata').list({ prefix: text(prefix), cursor: text(cursor) || undefined });
    return [OK, [found.list_complete ? '' : found.cursor, ...found.keys.map((key) => key.name)]];
  },
  30: async ({ env }, [name, prefix, cursor]) => {
    const found = await binding(env, text(name), 'head').list({ prefix: text(prefix), cursor: text(cursor) || undefined });
    return [OK, [found.truncated ? found.cursor : '', ...found.objects.map((object) => object.key)]];
  },
  // D1 statements that all happen, or none: for each its text, how many values, and the values.
  31: async ({ env }, [name, ...fields]) => {
    const database = binding(env, text(name), 'prepare'), statements = [];
    for (let at = 0; at < fields.length;) {
      const end = at + 2 + Number(text(fields[at + 1]));
      statements.push(database.prepare(text(fields[at])).bind(...fields.slice(at + 2, end).map(decodeValue)));
      at = end;
    }
    await database.batch(statements);
    return [OK, []];
  },
  // The handler gave an error.
  22: async (state, [why]) => {
    state.failure = text(why);
    return [OK, []];
  },
});

async function perform(state, bytes) {
  try {
    const { operation, fields } = decodeCall(bytes);
    if (!Object.hasOwn(operations, operation)) throw new Error(`the host has no operation ${operation}`);
    return encodeReply(...await operations[operation](state, fields));
  } catch (error) {
    return encodeReply(FAILED, [String(error?.message ?? error)]);
  }
}

// An instance of the program, for one event at a time. `state` is that event's.
function link(module) {
  let state, memory, pending, reply;
  const bytes = (pointer, size) =>
    new Uint8Array(memory.buffer, Number(BigInt.asUintN(32, pointer)), Number(size));
  const print = (log, pointer, size) => { log(text(bytes(pointer, size)).trimEnd()); return size; };

  const send = (chunk) => {
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending); joined.set(chunk, pending.length);
    pending = joined;
    if (pending.length < 4) return;
    const size = 4 + new DataView(pending.buffer).getUint32(0, true);
    if (size < 5 || size > MOST_CALL_BYTES) throw new Error(`a call of ${size} bytes`);
    if (pending.length < size) return;
    const call = pending.slice(0, size);
    pending = pending.slice(size);
    reply = perform(state, call).then((all) => ({ all, at: 0 }));
  };

  const system = {
    write(fd, pointer, size) {
      const to = Number(BigInt.asIntN(32, fd));
      if (to === 1) return print(console.log, pointer, size);
      if (to === 2) return print(console.error, pointer, size);
      if (to !== CHANNEL) return -EBADF;
      send(bytes(pointer, size).slice());
      return size;
    },
    report: (pointer, size) => print(console.error, pointer, size),
    read: new WebAssembly.Suspending(async (fd, pointer, size) => {
      const from = Number(BigInt.asIntN(32, fd));
      if (from === 0) return 0n;
      if (from !== CHANNEL) return -EBADF;
      if (reply === null) return 0n;
      const { all, at } = await reply;
      const chunk = all.subarray(at, at + Number(size));
      bytes(pointer, chunk.length).set(chunk);
      reply = at + chunk.length < all.length ? { all, at: at + chunk.length } : null;
      return BigInt(chunk.length);
    }),
    clock_gettime(_clock, pointer) {
      const view = new DataView(memory.buffer), at = Number(BigInt.asUintN(32, pointer)), now = Date.now();
      view.setBigInt64(at, BigInt(Math.floor(now / 1000)), true);
      view.setBigInt64(at + 8, BigInt(now % 1000) * 1000000n, true);
      return 0n;
    },
    getrandom(pointer, size) {
      const target = bytes(pointer, size);
      for (let at = 0; at < target.length; at += 65536) crypto.getRandomValues(target.subarray(at, at + 65536));
      return size;
    },
    exit_group(status) { throw new Exit(Number(status & 255n)); },
  };
  const kinds = ['panicked', 'overflowed the stack', 'ran out of memory', 'overflowed a type', 'overflowed a table'];
  const rattle = {
    abort(kind) { throw new Error(`the program ${kinds[kind] ?? `aborted (${kind})`}`); },
    trap(pointer, size) { throw new Error(`unsupported: ${text(new Uint8Array(memory.buffer, pointer >>> 0, size >>> 0).slice())}`); },
    remainder: (a, b) => a % b,
  };

  const imports = { sys: {}, rattle: {} };
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== 'function') throw new Error('Workers have no threads, and this program spawns one');
    if (from === 'sys') {
      imports.sys[name] = system[name] ?? (() => { console.error(`no system call ${name} in a Worker`); return -ENOSYS; });
    } else {
      imports.rattle[name] = rattle[name] ?? (() => { throw new Error(`the host lacks rattle.${name}`); });
    }
  }
  const instance = new WebAssembly.Instance(module, imports);
  memory = instance.exports.memory;
  return {
    memory,
    globals: Object.keys(instance.exports).filter((name) => name.startsWith('state:')).map((name) => instance.exports[name]),
    start: WebAssembly.promising(instance.exports._start),
    begin(next) { state = next; pending = new Uint8Array(0); reply = null; },
  };
}

// Making an instance takes about a millisecond on Cloudflare, most of it for the memory. So a few are kept for later
// events. Each is first put back exactly as it was when new, so nothing of one event can reach another.
const MOST_IDLE = 4, MOST_IDLE_BYTES = 8 << 20;
const programs = new WeakMap();

function take(module) {
  let program = programs.get(module);
  if (!program) programs.set(module, program = { idle: [], fresh: null });
  const kept = program.idle.pop();
  if (kept) return kept;
  const made = link(module);
  program.fresh ??= freshState(made);
  return made;
}

function freshState({ memory, globals }) {
  const all = new Uint8Array(memory.buffer);
  let start = 0, end = all.length;
  while (start < end && all[start] === 0) start++;
  while (end > start && all[end - 1] === 0) end--;
  return { start, data: all.slice(start, end), globals: globals.map((global) => global.value) };
}

// Only for an instance whose program ended well. Memory never shrinks, so one that grew keeps its new part, as zeros. The
// program can't tell: where its heap ends is in a global, and it reads the memory's size only to see if it has to grow.
function giveBack(module, instance) {
  const { idle, fresh } = programs.get(module);
  if (idle.length >= MOST_IDLE || fresh.globals.length === 0 || instance.memory.buffer.byteLength > MOST_IDLE_BYTES) return;
  const all = new Uint8Array(instance.memory.buffer);
  all.fill(0, 0, fresh.start);
  all.set(fresh.data, fresh.start);
  all.fill(0, fresh.start + fresh.data.length);
  fresh.globals.forEach((value, index) => { instance.globals[index].value = value; });
  instance.begin(undefined);
  idle.push(instance);
}

// Runs the program for one event. Throws if it panics, or if its handler gives an error.
async function run(module, state) {
  const instance = take(module);
  instance.begin(state);
  try {
    const status = await instance.start();
    if ((status & 255) !== 0) throw new Error(`the program ended with status ${status & 255}`);
  } catch (error) {
    if (!(error instanceof Exit && error.status === 0)) throw error;
  }
  giveBack(module, instance);
  if (state.failure !== undefined) throw new Error(state.failure);
}

// Answers as soon as the program responds. The rest of its run, if any, goes on after that.
async function respond(module, state) {
  const log = (error) => console.error(`rattle-cloudflare: ${error?.message ?? error}`);
  const responded = new Promise((resolve) => { state.responded = resolve; });
  const done = run(module, state).then(() => null, (error) => error);
  const error = await Promise.race([responded, done]);
  if (state.response) {
    state.context.waitUntil(done.then((late) => { if (late) log(late); }));
    return state.response;
  }
  log(error ?? new Error('the program ended without a response'));
  return new Response('Internal Server Error', { status: 500 });
}

function messageBody(body) {
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new Uint8Array(body.buffer ?? body, body.byteOffset ?? 0, body.byteLength);
  return JSON.stringify(body);
}

export const createWorker = (module) => ({
  fetch: (request, env, context) => respond(module, { env, context, event: async () => ['fetch', ...await incoming(request)] }),
  // An error in these two is thrown on, so that Cloudflare records it, and sends the messages again.
  scheduled: ({ cron, scheduledTime }, env) =>
    run(module, { env, event: async () => ['scheduled', cron, String(scheduledTime)] }),
  queue: ({ queue, messages }, env) => run(module, {
    env,
    messages,
    event: async () =>
      ['queue', queue, ...messages.flatMap(({ id, attempts, body }) => [id, String(attempts), messageBody(body)])],
  }),
});

/** The class of a Durable Object, whose handlers the program has under this name. */
export const createObject = (module, name) => class {
  constructor(context, env) {
    const { id, storage } = context;
    this.state = (event) =>
      ({ env, context, storage, event: async () => ['object', name, id.name ?? id.toString(), ...await event()] });
  }

  fetch(request) {
    return respond(module, this.state(async () => ['fetch', ...await incoming(request)]));
  }

  alarm() {
    return run(module, this.state(async () => ['alarm']));
  }

  webSocketMessage(socket, data) {
    const type = typeof data === 'string' ? 'text' : 'bytes';
    return run(module, this.state(async () => ['message', kept(socket).id, type, messageBody(data)]));
  }

  async webSocketClose(socket, code, reason) {
    await run(module, this.state(async () => ['close', kept(socket).id, String(code), reason]));
    // Older compatibility dates leave it to us to answer the other side's close. A code such as 1006 can't be sent.
    try { socket.close(code, reason); } catch { socket.close(); }
  }

  webSocketError(socket) {
    return run(module, this.state(async () => ['close', kept(socket).id, '1006', 'the connection failed']));
  }
};
