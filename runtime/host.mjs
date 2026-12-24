// Runs a Rattle program once for each request, in an instance of its own.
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

// Each takes the call's fields, and gives the reply's status and fields.
const operations = {
  // The request: method, URL, body, then header names and values.
  0: async ({ request }) =>
    [OK, [request.method, request.url, new Uint8Array(await request.arrayBuffer()), ...flat(request.headers)]],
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
  5: async (_state, [method, url, body, ...headers]) => {
    const reply = await fetch(text(url), {
      method: text(method), headers: headersFrom(headers), body: body.length > 0 ? body : undefined,
    });
    return [OK, [String(reply.status), new Uint8Array(await reply.arrayBuffer()), ...flat(reply.headers)]];
  },
};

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

export async function handle(module, request, env) {
  const state = { request, env, response: null };
  try {
    const status = await WebAssembly.promising(link(module, state).exports._start)();
    if ((status & 255) !== 0) throw new Error(`the program ended with status ${status & 255}`);
    if (!state.response) throw new Error('the program ended without a response');
    return state.response;
  } catch (error) {
    if (error instanceof Exit && error.status === 0 && state.response) return state.response;
    console.error(`rattle-cloudflare: ${error?.message ?? error}`);
    return new Response('Internal Server Error', { status: 500 });
  }
}

export const createWorker = (module) => ({ fetch: (request, env) => handle(module, request, env) });
