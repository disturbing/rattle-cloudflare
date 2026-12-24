// Runs a Rattle program once for each event (a request, a cron, a batch of messages), in an instance of its own.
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

const received = async (reply) =>
  [OK, [String(reply.status), new Uint8Array(await reply.arrayBuffer()), ...flat(reply.headers)]];

function inObject({ storage }) {
  if (!storage) throw new Error('only a Durable Object has this storage');
  return storage;
}

// Each takes the call's fields, and gives the reply's status and fields.
const operations = {
  // The event that the program was started for: its kind, then what that kind has.
  0: async ({ event }) => [OK, await event()],
  // The response: status, body, then header names and values.
  1: async (state, [status, body, ...headers]) => {
    if (state.response) throw new Error('the program has already responded');
    const code = Number(text(status));
    const bare = code === 101 || code === 204 || code === 205 || code === 304;
    state.response = new Response(bare ? null : body, { status: code, headers: headersFrom(headers) });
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
  5: async (_state, fields) => received(await fetch(...outgoing(fields))),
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
  // R2. An object: its bytes, then its content type, which may be empty.
  7: async ({ env }, [name, key]) => {
    const object = await binding(env, text(name), 'head').get(text(key));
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
  12: async ({ env }, [name, ...request]) =>
    received(await binding(env, text(name), 'fetch').fetch(...outgoing(request))),
  13: async ({ env }, [name, object, ...request]) => {
    const objects = binding(env, text(name), 'idFromName');
    return received(await objects.get(objects.idFromName(text(object))).fetch(...outgoing(request)));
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

function link(module, state) {
  let memory, pending = new Uint8Array(0), reply = null;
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
  return instance;
}

// Runs the program for one event. Throws if it panics, or if its handler gives an error.
async function run(module, state) {
  try {
    const status = await WebAssembly.promising(link(module, state).exports._start)();
    if ((status & 255) !== 0) throw new Error(`the program ended with status ${status & 255}`);
  } catch (error) {
    if (!(error instanceof Exit && error.status === 0)) throw error;
  }
  if (state.failure !== undefined) throw new Error(state.failure);
}

async function respond(module, state) {
  try {
    await run(module, state);
    if (!state.response) throw new Error('the program ended without a response');
    return state.response;
  } catch (error) {
    console.error(`rattle-cloudflare: ${error?.message ?? error}`);
    return new Response('Internal Server Error', { status: 500 });
  }
}

function messageBody(body) {
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new Uint8Array(body.buffer ?? body, body.byteOffset ?? 0, body.byteLength);
  return JSON.stringify(body);
}

export const createWorker = (module) => ({
  fetch: (request, env) => respond(module, { env, event: async () => ['fetch', ...await incoming(request)] }),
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
  constructor({ id, storage }, env) {
    this.state = (event) => ({ env, storage, event: async () => ['object', name, id.name ?? id.toString(), ...await event()] });
  }

  fetch(request) {
    return respond(module, this.state(async () => ['fetch', ...await incoming(request)]));
  }

  alarm() {
    return run(module, this.state(async () => ['alarm']));
  }
};
