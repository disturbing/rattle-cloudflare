// Runs a Rattle program once for each event (a request, a cron, a batch of messages), in an instance as good as new.
//
// The program talks to this host over descriptor 3: it writes one call, then reads one reply. A read
// waits for the reply's promise, with the WebAssembly stack suspended (JSPI), so Rattle code just blocks.
//
//   call:  u32 size of what follows, u8 operation, fields
//   reply: u32 size of what follows, u8 status (0 ok, 1 absent, 2 error with a message), fields
//   field: u32 size, bytes.  Integers are little-endian.

import { connect } from 'cloudflare:sockets';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

// JSPI came with this release. Cloudflare's own servers are always newer; an old local install may not be.
// package.json and the README state it too, and test/minimum.test.mjs runs exactly this one.
export const MINIMUM_WORKERD = '1.20250521.0';
if (typeof WebAssembly.Suspending !== 'function') {
  throw new Error(`rattle-cloudflare needs workerd ${MINIMUM_WORKERD} or later: this one has no WebAssembly.Suspending (JSPI)`);
}

const CHANNEL = 3;
const ENOSYS = 38n, EBADF = 9n;
// The most memory that an isolate has, in WebAssembly's pages, and what the heap of `rattle build` takes at a time.
const PAGE = 65536, MOST_PAGES = 2048, SEGMENT_PAGES = 32;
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
  const found = Object.hasOwn(env, name) ? env[name] : undefined;
  if (typeof found?.[method] !== 'function') throw new Error(`no binding named ${name} has ${method}`);
  return found;
}

// With `streamed`, the program gets a stream's number for the body, and reads it in parts.
const incoming = async (request, state, streamed) => [request.method, request.url,
  streamed ? opened(state, request.body) : new Uint8Array(await request.arrayBuffer()), ...flat(request.headers)];

const outgoing = ([method, url, body, ...headers]) =>
  [text(url), { method: text(method), headers: headersFrom(headers), body: body.length > 0 ? body : undefined }];

// A reply that opens a WebSocket is kept, for the program to answer with: it only sees the status 101.
const received = async (state, reply) => {
  if (reply.webSocket) state.socket = reply.webSocket;
  return [OK, [String(reply.status), new Uint8Array(await reply.arrayBuffer()), ...flat(reply.headers)]];
};

// What the program holds open (streams, TCP connections, WebSockets), by a number that it is given.
function hold(state, thing) {
  state.held ??= new Map();
  const id = String(state.held.size);
  state.held.set(id, thing);
  return id;
}

function held(state, id) {
  const thing = state.held?.get(text(id));
  if (!thing) throw new Error('nothing is open under this number');
  return thing;
}

const opened = (state, stream) => hold(state, { stream, reader: null });
const readerOf = (thing) => (thing.reader ??= thing.stream?.getReader());
const cancel = async ({ reader, stream }) => { await (reader ?? stream)?.cancel(); };
const writerOf = (state, id) => {
  const writer = id.length > 0 ? held(state, id).writer : state.writer;
  if (!writer) throw new Error('this is not open for writing');
  return writer;
};

function heldSocket(state, socket) {
  const thing = { socket, messages: [], waiting: null };
  const take = (message) => {
    if (thing.waiting) { thing.waiting(message); thing.waiting = null; } else thing.messages.push(message);
  };
  // Some compatibility dates give binary messages as a Blob otherwise.
  try { socket.binaryType = 'arraybuffer'; } catch { /* An older workerd has only ArrayBuffers. */ }
  socket.addEventListener('message', ({ data }) => take([typeof data === 'string' ? 'text' : 'bytes', messageBody(data)]));
  socket.addEventListener('close', () => take(null));
  socket.addEventListener('error', () => take(null));
  socket.accept();
  return hold(state, thing);
}

// Values between JSON and JavaScript. JSON has no bytes, streams, dates or responses, so an argument has a stand-in:
// {"$bytes": 0} is the call's first blob, {"$stream": 0} a stream of it, and {"$date": 0} a time in milliseconds.
const revive = (json, blobs) => JSON.parse(json, (_key, value) => {
  if (value === null || typeof value !== 'object') return value;
  if ('$bytes' in value) return blobs[value.$bytes];
  if ('$stream' in value) return new Response(blobs[value.$stream]).body;
  if ('$date' in value) return new Date(value.$date);
  if ('$response' in value) return new Response(blobs[value.$response], { status: value.status, headers: value.headers });
  return value;
});

// Only the exact byte stand-in is special in an RPC result. Keep dates, streams and other JSON literal.
const reviveBytes = (json, blobs) => JSON.parse(json, (_key, value) => {
  if (value === null || typeof value !== 'object' || !Object.hasOwn(value, '$bytes') || Object.keys(value).length !== 1) return value;
  const index = value.$bytes;
  if (!Number.isSafeInteger(index) || index < 0 || index >= blobs.length) throw new TypeError('invalid $bytes index in RPC result');
  return blobs[index];
});

const plain = (value, blobs) => JSON.stringify(value, (_key, inner) => {
  if (blobs && inner !== null && typeof inner === 'object') {
    if (inner instanceof ArrayBuffer) return { $bytes: blobs.push(new Uint8Array(inner)) - 1 };
    if (ArrayBuffer.isView(inner)) return { $bytes: blobs.push(new Uint8Array(inner.buffer, inner.byteOffset, inner.byteLength)) - 1 };
    if (Object.hasOwn(inner, '$bytes') && Object.keys(inner).length === 1) {
      throw new TypeError('reserved $bytes object in binary binding result');
    }
  }
  if (typeof inner === 'bigint') return String(inner);
  if (inner instanceof Map) return Object.fromEntries(inner);
  if (inner instanceof ArrayBuffer) return [...new Uint8Array(inner)];
  if (ArrayBuffer.isView(inner)) return [...inner];
  return inner;
}) ?? 'null';

// The arguments of a method that another Worker calls: as JSON with stand-ins, and then the bytes that they stand for.
// Top-level RPC stubs stay in this invocation. Only the host can turn an argument index back into a capability.
function pack(state, values) {
  const blobs = [];
  const data = values.map((value, index) => {
    if (typeof value !== 'function' || typeof value.dup !== 'function') return value;
    state.references ??= new Map();
    state.references.set(index, value);
    return { $rpc: index };
  });
  const json = JSON.stringify(data, function (key, inner) {
    const value = this[key];  // A date has already become a string in `inner`.
    if (value instanceof Date) return { $date: value.getTime() };
    if (value instanceof ArrayBuffer) return { $bytes: blobs.push(new Uint8Array(value)) - 1 };
    if (ArrayBuffer.isView(value)) return { $bytes: blobs.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) - 1 };
    if (value instanceof ReadableStream) return { $stream: opened(state, value) };
    if (typeof value === 'bigint') return String(value);
    if (value instanceof Map) return Object.fromEntries(value);
    if (value instanceof Set) return [...value];
    const isPlain = value === null || typeof value !== 'object' || Array.isArray(value)
      || [Object.prototype, null].includes(Object.getPrototypeOf(value));
    if (!isPlain || typeof value === 'function') throw new TypeError('a Rattle Worker takes only data, bytes and streams as arguments');
    return inner;
  });
  // An outer object identifies calls requiring explicit opt-in, independent of the caller's data.
  return [state.references ? '{"references":' + json + '}' : json, ...blobs];
}

async function answer(state, value, keepBytes) {
  if (value instanceof Response) return [OK, ['response', ...(await received(state, value))[1]]];
  if (value instanceof ReadableStream) return [OK, ['stream', opened(state, value)]];
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return [OK, ['bytes', messageBody(value)]];
  const blobs = keepBytes ? [] : undefined;
  const json = plain(value, blobs);
  return [OK, blobs?.length ? ['json-bytes', json, ...blobs] : ['json', json]];
}

const targets = {
  binding: ({ env }, name) => {
    if (!Object.hasOwn(env, name) || typeof env[name] === 'string') throw new Error(`no binding named ${name}`);
    return env[name];
  },
  // A Durable Object: its binding and its name.
  object: ({ env }, both) => {
    const [name, object] = JSON.parse(both), objects = binding(env, name, 'idFromName');
    return objects.get(objects.idFromName(object));
  },
  storage: (state) => inObject(state),
  email: ({ email }) => {
    if (!email) throw new Error('this event has no email');
    return email;
  },
  cache: (_state, name) => (name === '' ? caches.default : caches.open(name)),
};

// A Workflow's step. The program does the work, so the step's callback waits until the program says how it went. The
// engine may call it again, to retry, and may not call it at all, if it knows the result from before a restart.
function beginStep(state, name, config, compensate) {
  if (!state.step) throw new Error('only a Workflow has steps');
  if (state.doing) throw new Error('a step is already being done');
  const doing = state.doing = { news: [], wake: null, attempt: null };
  const tell = (news) => { doing.news.push(news); doing.wake?.(); };
  const work = (context) => new Promise((resolve, reject) => {
    tell({ resolve, reject, number: context?.attempt ?? 1 });
  });
  const options = compensate ? [{ rollback: (result) => state.rollback(name, result) }] : [];
  state.step.do(name, config, work, ...options).then((value) => tell({ value }), (error) => tell({ error }));
  return nextOfStep(state);
}

async function nextOfStep(state) {
  const { doing } = state;
  while (doing.news.length === 0) await new Promise((resolve) => { doing.wake = resolve; });
  const news = doing.news.shift();
  if (news.resolve) {
    doing.attempt = news;
    return [OK, ['do', String(news.number)]];
  }
  state.doing = null;
  if ('error' in news) throw news.error;
  return [OK, ['done', String(news.value)]];
}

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

// Resolve secret names on each call. Never put provider errors, key material or
// user-supplied binding names into replies, even when PEM parsing fails.
function secret(env, name, use = 'signing') {
  const key = text(name);
  const value = Object.hasOwn(env, key) ? env[key] : undefined;
  if (typeof value !== 'string' || !value.length) throw new Error(`missing ${use} secret`);
  return value;
}

async function hmac({ env }, [name, data, signature], verify) {
  const value = secret(env, name);
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(value),
      { name: 'HMAC', hash: 'SHA-256' }, false, [verify ? 'verify' : 'sign']);
    if (verify) {
      const valid = signature.length === 32 && await crypto.subtle.verify('HMAC', key, signature, data);
      return [valid ? OK : ABSENT, []];
    }
    return [OK, [new Uint8Array(await crypto.subtle.sign('HMAC', key, data))]];
  } catch {
    throw new Error('HMAC-SHA-256 operation failed');
  }
}

async function signRs256({ env }, [name, data]) {
  const pem = secret(env, name).trim();
  if (pem.startsWith('-----BEGIN RSA PRIVATE KEY-----')) {
    throw new Error('PKCS#1 key refused, expected PKCS#8 PEM');
  }
  const match = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PRIVATE KEY-----$/.exec(pem);
  if (!match) throw new Error('expected unencrypted PKCS#8 PEM');
  try {
    const der = Uint8Array.from(atob(match[1]), c => c.charCodeAt(0));
    const algorithm = 'RSASSA-PKCS1-v1_5';
    const key = await crypto.subtle.importKey('pkcs8', der, { name: algorithm, hash: 'SHA-256' }, false, ['sign']);
    return [OK, [new Uint8Array(await crypto.subtle.sign(algorithm, key, data))]];
  } catch {
    throw new Error('RS256 signing failed, check the PKCS#8 RSA key');
  }
}

// AES-256-GCM. Sealed data is the nonce, the ciphertext and the tag. The program can't choose a nonce, since a second use of
// one with the same key would give both texts away.
const NONCE = 12, TAG = 16;

async function encryptionKey(env, name, use) {
  const value = secret(env, name, 'encryption').trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('expected an encryption secret of 32 bytes in Base64');
  return crypto.subtle.importKey('raw', Uint8Array.from(atob(value), c => c.charCodeAt(0)), 'AES-GCM', false, [use]);
}

async function seal({ env }, [name, data, bound]) {
  const key = await encryptionKey(env, name, 'encrypt'), iv = crypto.getRandomValues(new Uint8Array(NONCE));
  try {
    const parameters = { name: 'AES-GCM', iv, additionalData: bound, tagLength: TAG * 8 };
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(parameters, key, data));
    const sealed = new Uint8Array(NONCE + encrypted.length);
    sealed.set(iv);
    sealed.set(encrypted, NONCE);
    return [OK, [sealed]];
  } catch {
    throw new Error('AES-256-GCM encryption failed');
  }
}

async function open({ env }, [name, sealed, bound]) {
  const key = await encryptionKey(env, name, 'decrypt');
  try {
    const parameters = { name: 'AES-GCM', iv: sealed.subarray(0, NONCE), additionalData: bound, tagLength: TAG * 8 };
    return [OK, [new Uint8Array(await crypto.subtle.decrypt(parameters, key, sealed.subarray(NONCE)))]];
  } catch {
    // One answer for everything, too short included, so that it helps nobody to guess.
    throw new Error("the sealed data can't be opened");
  }
}

// The minimum workerd predates Uint8Array.toBase64. Keep spread calls bounded
// and encode whole triples so padding occurs only in the final chunk.
function base64url(data) {
  const chunk = 3 * 4096;
  let encoded = '';
  for (let i = 0; i < data.length; i += chunk) {
    encoded += btoa(String.fromCharCode(...data.subarray(i, i + chunk)));
  }
  return encoded.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Passing a runtime-created Request.signal directly to a stub can leave the
// object waiting after the client disconnects. Forward the abort explicitly.
async function objectFetch(state, stub, fields) {
  const [url, init] = outgoing(fields);
  const signal = !state.response && state.request?.signal;
  if (!signal) return received(state, await stub.fetch(url, init));
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try {
    return await received(state, await stub.fetch(url, { ...init, signal: controller.signal }));
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// One queue per name on this live object only. No signals are buffered.
// A Set preserves arrival order and lets a disconnected request unlink itself.
function waitForSignal({ signals, request }, [key, ms]) {
  if (!signals || !request) throw new Error('only a Durable Object fetch can wait for a signal');
  const name = text(key), delay = Number(text(ms)), signal = request.signal;
  if (!Number.isInteger(delay) || delay < 0 || delay > 0x7fffffff) throw new Error('invalid signal timeout');
  if (signal.aborted) throw new Error('request disconnected');
  if (!delay) return [ABSENT, []];
  return new Promise(resolve => {
    const queue = signals.get(name) ?? new Set();
    const finish = result => {
      if (!queue.delete(wake)) return;
      if (!queue.size) signals.delete(name);
      clearTimeout(timer);
      signal.removeEventListener('abort', leave);
      resolve(result);
    };
    const wake = () => finish([OK, []]);
    const leave = () => finish([FAILED, ['request disconnected']]);
    const timer = setTimeout(() => finish([ABSENT, []]), delay);
    signal.addEventListener('abort', leave, { once: true });
    queue.add(wake);
    signals.set(name, queue);
  });
}

function signalQueue({ signals }, [key, action]) {
  if (!signals) throw new Error('only a Durable Object has signals');
  const queue = signals.get(text(key));
  const mode = text(action);
  if (mode === 'count') return [OK, [String(queue?.size ?? 0)]];
  if (mode !== 'one' && mode !== 'all') throw new Error('invalid signal action');
  let count = 0;
  for (const wake of queue ?? []) {
    wake();
    count++;
    if (mode === 'one') break;
  }
  return [OK, [String(count)]];
}

// Each takes the call's fields, and gives the reply's status and fields.
const operations = {
  // The event that the program was started for: its kind, then what that kind has.
  0: async (state, [streamed]) => [OK, await state.event(streamed !== undefined)],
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

// Each statement's text, how many values it has, and those.
function decodeStatements(fields) {
  const statements = [];
  for (let at = 0; at < fields.length;) {
    const end = at + 2 + Number(text(fields[at + 1]));
    statements.push({ sql: text(fields[at]), values: fields.slice(at + 2, end).map(decodeValue) });
    at = end;
  }
  return statements;
}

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
  // Like 7, but keep the R2 body in the host and give the program a stream number.
  54: async (state, [name, key]) => {
    const object = await binding(state.env, text(name), 'head').get(text(key));
    if (object === null) return [ABSENT, []];
    return [OK, [opened(state, object.body), object.httpMetadata?.contentType ?? '']];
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
    return objectFetch(state, objects.get(objects.idFromName(text(object))), request);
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
    const database = binding(env, text(name), 'prepare');
    await database.batch(decodeStatements(fields).map(({ sql, values }) => database.prepare(sql).bind(...values)));
    return [OK, []];
  },
  // Any method of a binding, of the object's storage, of an email or of a cache: where, its name, the steps to the result
  // as JSON ({"call": method, "args": [...]} or {"get": property}), then blobs. The reply is what kind it is, and it.
  56: (state, fields) => operations[32](state, fields, true),
  32: async (state, [where, name, steps, ...blobs], keepBytes = false) => {
    if (!Object.hasOwn(targets, text(where))) throw new Error('no such target');
    let value = await targets[text(where)](state, text(name));
    const given = [];
    for (const { call, get, args = [] } of revive(text(steps), blobs)) {
      if (value === null || value === undefined) throw new Error(`there is nothing to take ${call ?? get} of`);
      if (call !== undefined && typeof value[call] !== 'function') throw new Error(`${text(name)} has no method ${call}`);
      value = call === undefined ? await value[get] : await value[call](...args);
      if (value !== null && typeof value === 'object') given.push(value);
    }
    let reply;
    try {
      reply = await answer(state, value, keepBytes);
      return reply;
    } finally {
      // Release the remote result even if serialization fails. Streams still have to be read.
      if (reply?.[1][0] !== 'stream') for (const thing of given.reverse()) thing[Symbol.dispose]?.();
    }
  },
  // Streams and TCP connections: read a part, write one, and end. No number means the response's own body.
  33: async (state, [id]) => {
    const { done, value } = await readerOf(held(state, id))?.read() ?? { done: true };
    return done ? [ABSENT, []] : [OK, [messageBody(value)]];
  },
  34: async (state, [id, bytes]) => {
    await writerOf(state, id).write(bytes);
    return [OK, []];
  },
  35: async (state, [id, why]) => {
    const writer = writerOf(state, id);
    if (id.length === 0) state.writer = null;
    await (why ? writer.abort(new Error(text(why))) : writer.close());
    return [OK, []];
  },
  // A response whose body is an open stream, or without a number, what the program writes from now on.
  36: async (state, [status, id, ...headers]) => {
    if (state.response) throw new Error('the program has already responded');
    let body;
    if (id.length > 0) {
      const thing = held(state, id);
      if (thing.reader) throw new Error('a part of this stream was already read');
      body = thing.stream;
      thing.passedOn = true;
    } else {
      const { readable, writable } = new IdentityTransformStream();
      body = readable;
      state.writer = writable.getWriter();
    }
    state.response = new Response(body, { status: Number(text(status)), headers: headersFrom(headers) });
    state.responded?.();
    return [OK, []];
  },
  // As 5, but the reply's body is a stream's number.
  37: async (state, fields) => {
    const reply = await fetch(...outgoing(fields));
    return [OK, [String(reply.status), opened(state, reply.body), ...flat(reply.headers)]];
  },
  // A TCP connection, to an address or through a Hyperdrive binding.
  38: async (state, [where, address, secureTransport]) => {
    const socket = text(where) === 'binding' ? binding(state.env, text(address), 'connect').connect()
      : connect(text(address), { secureTransport: text(secureTransport), allowHalfOpen: true });
    await socket.opened;
    return [OK, [hold(state, { stream: socket.readable, reader: null, writer: socket.writable.getWriter() })]];
  },
  // WebSockets that last as long as this event: open one, or without a URL, take the request's. Then receive, send, close.
  39: async (state, [url, ...headers]) => {
    if (url.length > 0) {
      const all = headersFrom(headers);
      all.set('upgrade', 'websocket');
      const { webSocket, status } = await fetch(text(url), { headers: all });
      if (!webSocket) throw new Error(`the server answered ${status}, without a WebSocket`);
      return [OK, [heldSocket(state, webSocket)]];
    }
    const { 0: client, 1: server } = new WebSocketPair();
    state.socket = client;
    return [OK, [heldSocket(state, server)]];
  },
  40: async (state, [id]) => {
    const thing = held(state, id);
    const message = thing.messages.length > 0 ? thing.messages.shift() : await new Promise((resolve) => { thing.waiting = resolve; });
    if (message === null) thing.messages.push(null);
    return message === null ? [ABSENT, []] : [OK, message];
  },
  41: async (state, [id, type, data]) => {
    held(state, id).socket.send(text(type) === 'text' ? text(data) : data);
    return [OK, []];
  },
  42: async (state, [id, code, reason]) => {
    held(state, id).socket.close(Number(text(code)), text(reason));
    return [OK, []];
  },
  // Workflows: begin a step, say how its work went (with a third field, not to be retried), wait, and give the result.
  43: async (state, [name, config, mode]) => beginStep(state, text(name), JSON.parse(text(config)), text(mode) === 'rollback'),
  44: async (state, [how, value, last]) => {
    if (!state.doing?.attempt) throw new Error('no step is being done');
    const { resolve, reject } = state.doing.attempt;
    state.doing.attempt = null;
    if (text(how) === 'ok') resolve(text(value));
    else reject(last ? new state.NonRetryableError(text(value)) : new Error(text(value)));
    return nextOfStep(state);
  },
  45: async ({ step }, [how, name, ...rest]) => {
    if (!step) throw new Error('only a Workflow has steps');
    if (text(how) === 'event') {
      const [type, timeout] = rest.map(text);
      return [OK, [plain((await step.waitForEvent(text(name), { type, timeout: Number(timeout) })).payload)]];
    }
    await (text(how) === 'until' ? step.sleepUntil(text(name), new Date(Number(text(rest[0])))) : step.sleep(text(name), Number(text(rest[0]))));
    return [OK, []];
  },
  46: async (state, [json]) => {
    state.output = JSON.parse(text(json));
    return [OK, []];
  },
  // A request to a Worker of a dispatch namespace.
  47: async (state, [name, worker, ...request]) =>
    received(state, await binding(state.env, text(name), 'get').get(text(worker)).fetch(...outgoing(request))),
  // What a method that another Worker called gives: JSON, bytes, or an open stream.
  48: async (state, [kind, value, ...blobs]) => {
    if (text(kind) === 'json') state.output = JSON.parse(text(value));
    else if (text(kind) === 'json-bytes') state.output = reviveBytes(text(value), blobs);
    else if (text(kind) === 'bytes') state.output = value;
    else if (text(kind) === 'reference') {
      const ref = state.references?.get(Number(text(value)));
      if (!ref) throw new TypeError('no RPC reference at this argument index');
      state.output = ref.dup();
    }
    else {
      const thing = held(state, value);
      if (thing.reader) throw new Error('a part of this stream was already read');
      state.output = thing.stream;
      thing.passedOn = true;
    }
    state.responded?.();
    return [OK, []];
  },
  // The handler gave an error.
  22: async (state, [why]) => {
    state.failure = text(why);
    state.responded?.();
    return [OK, []];
  },
  // Go on even if the client leaves.
  49: async ({ keep }) => {
    keep?.();
    return [OK, []];
  },
  50: async ({ messages }, [index]) => {
    const message = messages?.[Number(text(index))];
    if (!message) throw new Error('this event has no such message');
    message.ack();
    return [OK, []];
  },
  // The rest of a stream isn't wanted.
  51: async (state, [id]) => {
    await cancel(held(state, id));
    return [OK, []];
  },
  // Like 5, but let the caller inspect a redirect before sending another request.
  52: async (state, fields) => {
    const [url, init] = outgoing(fields);
    return received(state, await fetch(url, { ...init, redirect: 'manual' }));
  },
  // A single JS module with no inherited bindings or outbound access.
  58: async (state, [name, date, source, ...fields]) => {
    const loader = binding(state.env, text(name), 'load');
    const child = loader.load({
      compatibilityDate: text(date), mainModule: 'main.js',
      modules: { 'main.js': text(source) }, globalOutbound: null,
    });
    return received(state, await child.getEntrypoint().fetch(...outgoing(fields)));
  },
  // Transfer ownership to the transformed stream. Only the final reader is cancelled on exit.
  57: async (state, [id, selector, action, value]) => {
    const input = held(state, id);
    if (input.reader || input.passedOn) throw new Error('HTML rewriting needs an unread stream');
    const mode = text(action), replacement = text(value);
    if (mode !== 'remove' && mode !== 'text') throw new Error('unknown HTML rewrite action');
    const rewriter = new HTMLRewriter().on(text(selector), {
      element(element) {
        if (mode === 'remove') element.remove();
        else element.setInnerContent(replacement, { html: false });
      },
    });
    const output = rewriter.transform(new Response(input.stream, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    input.passedOn = true;
    return [OK, [opened(state, output.body)]];
  },
  // Fail open only when requested by this fetch handler and accepted by the runtime.
  55: async (state) => {
    if (!state.request || state.storage || typeof state.context?.passThroughOnException !== 'function') {
      throw new Error('passThroughOnException needs a Worker fetch context');
    }
    if (state.request.bodyUsed) throw new Error('the request body was already consumed');
    if (!state.passThrough) {
      state.context.passThroughOnException();
      state.passThrough = true;
    }
    return [OK, []];
  },
  59: async (_, [data]) => [OK, [new Uint8Array(await crypto.subtle.digest('SHA-256', data))]],
  60: (state, fields) => hmac(state, fields, false),
  61: (state, fields) => hmac(state, fields, true),
  62: signRs256,
  63: (_, [data]) => [OK, [base64url(data)]],
  64: waitForSignal,
  65: signalQueue,
  // As 5, within a time limit that comes first. Absent means that the time ran out.
  66: async (state, [milliseconds, ...fields]) => {
    const delay = Number(text(milliseconds));
    if (!Number.isInteger(delay) || delay < 1 || delay > 0x7fffffff) {
      throw new Error(`a time limit is from 1 to 2147483647 milliseconds, not ${text(milliseconds)}`);
    }
    const [url, init] = outgoing(fields);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), delay);
    try {
      const reply = await received(state, await fetch(url, { ...init, signal: controller.signal }));
      // A body that the abort cut short must not pass for a whole one.
      return controller.signal.aborted ? [ABSENT, []] : reply;
    } catch (error) {
      if (controller.signal.aborted) return [ABSENT, []];
      throw error;
    } finally {
      clearTimeout(timer);
    }
  },
  67: seal,
  68: open,
  // Statements on an object's own database, in one transaction. What fails throws, and that undoes all of them.
  69: async (state, fields) => {
    const storage = inObject(state), statements = decodeStatements(fields);
    storage.transactionSync(() => {
      // A cursor that isn't read to its end may not have run the whole statement.
      for (const { sql, values } of statements) storage.sql.exec(sql, ...values).toArray();
    });
    return [OK, []];
  },
  // Read one field on demand. Keep incoming metadata off the outgoing request and its headers.
  53: async ({ request }, [name]) => {
    const cf = request?.cf, key = text(name);
    const value = cf && Object.hasOwn(cf, key) ? cf[key] : undefined;
    return typeof value === 'string' ? [OK, [value]] : [ABSENT, []];
  },
});

async function perform(state, bytes) {
  try {
    const { operation, fields } = decodeCall(bytes);
    if (state.warming && operation !== 0 && operation !== 22) throw new Error('there is no event yet');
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
  const print = (log, pointer, size) => {
    if (!state.warming) log(text(bytes(pointer, size)).trimEnd());
    return size;
  };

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
    async readNow(fd, pointer, size) {
      const from = Number(BigInt.asIntN(32, fd));
      if (from === 0) return 0n;
      if (from !== CHANNEL) return -EBADF;
      if (reply === null) return 0n;
      const { all, at } = await reply;
      const chunk = all.subarray(at, at + Number(size));
      bytes(pointer, chunk.length).set(chunk);
      reply = at + chunk.length < all.length ? { all, at: at + chunk.length } : null;
      return BigInt(chunk.length);
    },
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
  system.read = new WebAssembly.Suspending(system.readNow);
  const kinds = ['panicked', 'overflowed the stack', 'ran out of memory', 'overflowed a type', 'overflowed a table'];
  const rattle = {
    abort(kind) { throw new Error(`the program ${kinds[kind] ?? `aborted (${kind})`}`); },
    trap(pointer, size) { throw new Error(`unsupported: ${text(new Uint8Array(memory.buffer, pointer >>> 0, size >>> 0).slice())}`); },
    remainder: (a, b) => a % b,
  };

  const [notes] = WebAssembly.Module.customSections(module, 'rattle-cloudflare');
  if (notes) return linkOwn(JSON.parse(text(new Uint8Array(notes))));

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
    get reusable() { return this.globals.length > 0; },
    start: WebAssembly.promising(instance.exports._start),
    begin(next) { state = next; pending = new Uint8Array(0); reply = null; },
  };

  // A module of `rattle build --target wasm32`. The host gives it its memory and answers it by number: all system calls come
  // through one import. The build notes how many pages it starts with, the name of its entry, and whether memory is all
  // that it can change.
  function linkOwn({ pages, entry, reusable, compact }) {
    memory = new WebAssembly.Memory({ initial: pages, maximum: MOST_PAGES });
    // Pages from here on are the program's to map. They are zero: nothing ran before, or `giveBack` cleared them.
    let end = pages * PAGE;
    const map = (size) => {
      // The single-thread allocator needs consecutive byte ranges, including
      // across small requests. The standard allocator needs aligned segments.
      const segment = SEGMENT_PAGES * PAGE;
      const start = !compact && size > segment / 2 ? Math.ceil(end / segment) * segment : end;
      const next = Math.ceil((start + size) / PAGE), have = memory.buffer.byteLength / PAGE;
      if (next > MOST_PAGES) return 0n;
      if (next > have) {
        try { memory.grow(next - have); } catch { return 0n; }
      }
      end = compact ? start + size : next * PAGE;
      return BigInt(start);
    };
    // Their numbers on x86-64 Linux.
    const numbered = {
      0: system.readNow, 1: system.write, 228: system.clock_gettime, 231: system.exit_group, 318: system.getrandom, 4294967296: system.report,
    };
    const host = {
      m: memory,
      0: () => { throw new Error('the program overflowed the stack'); },
      1: () => { throw new Error('the program panicked'); },
      2: new WebAssembly.Suspending((number, ...parameters) => {
        const call = numbered[number];
        if (call) return call(...parameters);
        console.error(`no system call ${number} in a Worker`);
        return -ENOSYS;
      }),
      3: (size) => map(Number(size)),
      4: () => 0n,
      5: (pointer, size, newSize) => {
        const moved = map(Number(newSize));
        if (moved !== 0n) bytes(moved, newSize).set(bytes(pointer, size < newSize ? size : newSize));
        return moved;
      },
    };
    const { exports } = new WebAssembly.Instance(module, { host });
    return {
      memory,
      globals: [],
      reusable,
      start: WebAssembly.promising(exports[entry]),
      begin(next) { state = next; pending = new Uint8Array(0); reply = null; end = pages * PAGE; },
    };
  }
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
  // Four bytes at a time: over a megabyte is zero, and V8 has not optimized this loop yet when it runs.
  const words = new Uint32Array(memory.buffer);
  let start = 0, end = words.length;
  while (start < end && words[start] === 0) start++;
  while (end > start && words[end - 1] === 0) end--;
  return { start: start * 4, data: new Uint8Array(memory.buffer).slice(start * 4, end * 4), globals: globals.map((global) => global.value) };
}

// Only for an instance whose program ended well. Memory never shrinks, so one that grew keeps its new part, as zeros. The
// program can't tell: where its heap ends is in a global, and it reads the memory's size only to see if it has to grow.
function giveBack(module, instance) {
  const { idle, fresh } = programs.get(module);
  if (idle.length >= MOST_IDLE || !instance.reusable || instance.memory.buffer.byteLength > MOST_IDLE_BYTES) return;
  const all = new Uint8Array(instance.memory.buffer);
  all.fill(0, 0, fresh.start);
  all.set(fresh.data, fresh.start);
  all.fill(0, fresh.start + fresh.data.length);
  fresh.globals.forEach((value, index) => { instance.globals[index].value = value; });
  instance.begin(undefined);
  idle.push(instance);
}

// Runs the program for one event. Throws if it panics.
async function execute(module, state) {
  const instance = take(module);
  instance.begin(state);
  try {
    const status = await instance.start();
    if ((status & 255) !== 0) throw new Error(`the program ended with status ${status & 255}`);
  } catch (error) {
    if (!(error instanceof Exit && error.status === 0)) throw error;
  }
  giveBack(module, instance);
  // An unread body would hold its connection for as long as a response is still being sent.
  for (const thing of state.held?.values() ?? []) if (!thing.passedOn) cancel(thing).catch(() => {});
}

// V8 compiles a function when it is first called. With making the instance, that made the first request of each isolate take
// about 18 ms longer on Cloudflare. So the program runs once while the Worker starts, for an event of a kind that it has no
// handler for. It can call nothing outside, and what it prints is dropped. The instance is then put back as new, as after
// any event, or dropped if the run failed.
async function warmUp(module) {
  if (programs.has(module)) return; // A Worker with several classes comes here for each.
  try {
    await execute(module, { warming: true, event: async () => ['none'] });
  } catch { /* The first request will show what is wrong. */ }
}

// The same for an event without an answer. Throws if the handler gives an error too.
async function run(module, state) {
  await execute(module, state);
  if (state.failure !== undefined) throw new Error(state.failure);
}

const log = (error) => console.error(`rattle-cloudflare: ${error?.message ?? error}`);

// Runs the program until it answers or ends, and gives its error, if any. After an answer, the rest of its run goes on.
async function start(module, state) {
  const answered = new Promise((resolve) => { state.responded = resolve; });
  let end;
  const ended = new Promise((resolve) => { end = resolve; });
  // Without this, Cloudflare cancels the event when the client leaves before the answer.
  state.keep = () => state.context.waitUntil(ended);
  const done = execute(module, state).then(() => null, (error) => error);
  const early = await Promise.race([answered, done]);
  // Once there is an answer, an error can only be logged. A body that was still being written then must not look complete.
  const failed = () => (state.failure === undefined ? null : new Error(state.failure));
  state.context.waitUntil(done.then(async (late) => {
    const error = late ?? (state.response ? failed() : null);
    if (error && error !== early) log(error);
    end();
    await state.writer?.abort(late ?? new Error('the program ended before the body did')).catch(() => {});
  }));
  return state.response ? null : early ?? failed();
}

async function respond(module, state) {
  const error = await start(module, state);
  if (state.response) return state.response;
  const failure = error ?? new Error('the program ended without a response');
  if (state.passThrough) throw failure;
  log(failure);
  return new Response('Internal Server Error', { status: 500 });
}

// A method that another Worker calls. An error is thrown on to the caller.
async function callMethod(module, state) {
  const error = await start(module, state);
  if (error) throw error;
  return state.response ?? state.output;
}

// The program knows its methods, and JavaScript doesn't, so any name that the class itself lacks is a call of one.
const withMethods = (self, call) => new Proxy(self, {
  get(target, name, receiver) {
    const isOwn = typeof name !== 'string' || ['then', 'fetch', 'connect'].includes(name) || name in Object.getPrototypeOf(target);
    return isOwn ? Reflect.get(target, name, receiver) : (...values) => call(name, values);
  },
});

function messageBody(body) {
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new Uint8Array(body.buffer ?? body, body.byteOffset ?? 0, body.byteLength);
  return JSON.stringify(body);
}

export const createWorker = (module) => {
  warmUp(module);
  return handlers(module);
};

const handlers = (module) => ({
  fetch: (request, env, context) => {
    const state = { env, context, request };
    state.event = async (streamed) => ['fetch', ...await incoming(request, state, streamed)];
    return respond(module, state);
  },
  // An error in one of these is thrown on, so that Cloudflare records it, and sends the messages again.
  connect: async (socket, env, context) => {
    const { localAddress, remoteAddress } = await socket.opened;
    const state = { env, context };
    const id = hold(state, { stream: socket.readable, reader: null, writer: socket.writable.getWriter() });
    state.event = async () => ['connect', id, localAddress ?? '', remoteAddress ?? '', socket.protocol ?? 'tcp'];
    await run(module, state);
  },
  scheduled: ({ cron, scheduledTime }, env) =>
    run(module, { env, event: async () => ['scheduled', cron, String(scheduledTime)] }),
  queue: ({ queue, messages }, env) => run(module, {
    env,
    messages,
    event: async () =>
      ['queue', queue, ...messages.flatMap(({ id, attempts, body }) => [id, String(attempts), messageBody(body)])],
  }),
  email: (email, env) => run(module, {
    env,
    email,
    event: async () =>
      ['email', email.from, email.to, new Uint8Array(await new Response(email.raw).arrayBuffer()), ...flat(email.headers)],
  }),
  tailStream: async (onset, env) => {
    const accept = (event) => run(module, { env, event: async () => ['tailStream', plain(event)] });
    await accept(onset);
    return accept;
  },
  tail: (events, env) => run(module, { env, event: async () => ['tail', plain(events)] }),
});

/** The class of a Workflow, whose handler the program has under this name. */
export const createWorkflow = ({ WorkflowEntrypoint, NonRetryableError }, module, name) => class extends WorkflowEntrypoint {
  async run({ payload, timestamp, instanceId }, step) {
    const state = {
      env: this.env,
      step,
      NonRetryableError,
      // A rollback can run after the original instance has returned to the pool.
      rollback: (stepName, { output, error }) => run(module, {
        env: this.env,
        event: async () => ['rollback', name, instanceId, stepName, String(error?.message ?? error),
          ...(output === undefined ? [] : [String(output)])],
      }),
      event: async () => ['workflow', name, instanceId, String(timestamp.getTime()), plain(payload)],
    };
    await run(module, state);
    return state.output;
  }
};

// Where an instance keeps what its handlers need: under a name that no caller can ask for.
const STATE = Symbol('state');

/** The class of an entrypoint, whose methods the program has under this name. The default one has the other handlers too. */
export const createEntrypoint = (module, name) => {
  const Entrypoint = class extends WorkerEntrypoint {
    constructor(context, env) {
      super(context, env);
      this[STATE] = { env, context };
      return withMethods(this, (method, values) => {
        const state = { env, context };
        const packed = pack(state, values);
        state.event = async () => ['rpc', name, method, plain(context.props ?? null), ...packed];
        return callMethod(module, state);
      });
    }
  };
  if (name !== 'default') return Entrypoint;
  const worker = createWorker(module);
  for (const [event, handler] of Object.entries(worker)) {
    Entrypoint.prototype[event] = function (value) { return handler(value, this[STATE].env, this[STATE].context); };
  }
  return Entrypoint;
};

/** The class of a Durable Object, whose handlers the program has under this name. */
export const createObject = (module, name) => class extends DurableObject {
  constructor(context, env) {
    super(context, env);
    const { id, storage } = context;
    const signals = new Map();
    this[STATE] = (event) =>
      ({ env, context, storage, signals, event: async () => ['object', name, id.name ?? id.toString(), ...await event()] });
    return withMethods(this, (method, values) => {
      const state = this[STATE](async () => ['rpc', method, 'null', ...packed]), packed = pack(state, values);
      return callMethod(module, state);
    });
  }

  fetch(request) {
    const state = this[STATE](async () => ['fetch', ...await incoming(request)]);
    state.request = request;
    return respond(module, state);
  }

  alarm() {
    return run(module, this[STATE](async () => ['alarm']));
  }

  webSocketMessage(socket, data) {
    const type = typeof data === 'string' ? 'text' : 'bytes';
    return run(module, this[STATE](async () => ['message', kept(socket).id, type, messageBody(data)]));
  }

  async webSocketClose(socket, code, reason) {
    await run(module, this[STATE](async () => ['close', kept(socket).id, String(code), reason]));
    // Older compatibility dates leave it to us to answer the other side's close. A code such as 1006 can't be sent.
    try { socket.close(code, reason); } catch { socket.close(); }
  }

  webSocketError(socket) {
    return run(module, this[STATE](async () => ['close', kept(socket).id, '1006', 'the connection failed']));
  }
};
