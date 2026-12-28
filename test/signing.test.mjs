import assert from 'node:assert/strict';
import { createDecipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Public test vector from https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
const WEBHOOK_SECRET = "It's a Secret to Everybody";
const payload = 'Hello, World!';
const mac = '757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';

function example(t, path, bindings, outboundService = () => new Response(null, { status: 502 })) {
  const build = fileURLToPath(new URL(path, import.meta.url));
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: build, compatibilityDate: '2026-12-17', cf: {}, bindings, outboundService,
    modules: [
      { type: 'ESModule', path: build + 'shim.mjs' },
      { type: 'ESModule', path: build + 'host.mjs' },
      { type: 'CompiledWasm', path: build + 'app.wasm' },
    ],
  }));
  t.after(() => worker.dispose());
  return (path, body, signature) => worker.dispatchFetch('https://worker.test' + path, {
    method: 'POST', body, headers: signature ? { 'X-Hub-Signature-256': signature } : {},
  });
}

test('only a verified webhook sends an App JWT to GitHub, without following redirects', async t => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const requests = [];
  const ask = example(t, '../examples/signing/build/', {
    WEBHOOK_SECRET, GITHUB_CLIENT_ID: 'Iv1.example',
    GITHUB_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).replaceAll('\n', '\r\n'),
  }, request => {
    requests.push(request);
    return requests.length === 1 ? new Response('private API reply') : Response.redirect('https://other.test/');
  });
  const header = 'sha256=' + mac;
  for (const [body, sig] of [[payload], ['Hello, World?', header], [payload, 'sha1=' + mac],
    [payload, header.slice(0, -1)], [payload, 'sha256=' + '+7' + mac.slice(2)], [payload, header + ', ' + header]]) {
    const response = await ask('/webhook', body, sig);
    assert.equal(response.status, 401);
    assert.equal(await response.text(), 'invalid signature');
  }
  assert.equal(requests.length, 0);
  const response = await ask('/webhook', payload, header);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'verified');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.github.com/app');
  assert.equal(requests[0].method, 'GET');
  const token = requests[0].headers.get('authorization');
  assert.ok(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(token));
  const [head, claims, signature] = token.slice(7).split('.');
  const decode = part => JSON.parse(Buffer.from(part, 'base64url'));
  assert.deepEqual(decode(head), { alg: 'RS256', typ: 'JWT' });
  const { iat, exp, iss } = decode(claims);
  assert.equal(iss, 'Iv1.example');
  assert.ok(Number.isSafeInteger(iat) && Number.isSafeInteger(exp));
  assert.equal(exp - iat, 600);
  assert.ok(verify('RSA-SHA256', Buffer.from(head + '.' + claims), publicKey, Buffer.from(signature, 'base64url')));
  const raw = Buffer.from([0, 255, 13, 10, 128]);
  const redirected = await ask('/webhook', raw, 'sha256=' + createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex'));
  assert.equal(redirected.status, 502);
  assert.equal(requests.length, 2);
});

test('digest and HMAC preserve bytes, signing errors cannot echo a key or secret', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ask = example(t, './build/signing/', {
    WEBHOOK_SECRET, EMPTY: '', OLD_KEY: privateKey.export({ type: 'pkcs1', format: 'pem' }),
    BAD_KEY: '-----BEGIN PRIVATE KEY-----\nc2VjcmV0\n-----END PRIVATE KEY-----',
  });
  const raw = Buffer.from([0, 255, 13, 10, 128]);
  for (const [path, input, expected] of [['/sha', raw, createHash('sha256').update(raw).digest('hex')],
    ['/mac', payload, mac], ['/mac', raw, createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex')]]) {
    const response = await ask(path, input);
    assert.equal(response.status, 200);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('hex'), expected);
  }
  for (const [path, message] of [['/missing', 'missing signing secret'], ['/empty', 'missing signing secret'],
    ['/pkcs1', 'PKCS#1 key refused, expected PKCS#8 PEM'], ['/bad', 'RS256 signing failed, check the PKCS#8 RSA key']]) {
    const response = await ask(path, raw);
    assert.equal(response.status, 400);
    assert.equal(await response.text(), message);
  }
});

test('a missing webhook secret or invalid App key fails closed without contacting GitHub', async t => {
  for (const bindings of [{}, { WEBHOOK_SECRET, GITHUB_CLIENT_ID: 'Iv1.test', GITHUB_PRIVATE_KEY: 'invalid-key' }]) {
    let requests = 0;
    const ask = example(t, '../examples/signing/build/', bindings, () => {
      requests++;
      return new Response('unexpected request');
    });
    const response = await ask('/webhook', payload, 'sha256=' + mac);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'webhook processing failed');
    assert.equal(requests, 0);
  }
});

const hex = text => Buffer.from(text, 'hex');
const zeros = count => Buffer.alloc(count);
/** What the fixture takes to seal and to open. */
const framed = (content, bound = zeros(0)) => Buffer.concat([Buffer.from([bound.length]), bound, content]);
async function answered(response) {
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
}
async function refused(response, message) {
  assert.equal(response.status, 400);
  assert.equal(await response.text(), message);
}
const CLOSED = "the sealed data can't be opened";

// Test cases 13, 14 and 16 of "The Galois/Counter Mode of Operation (GCM)" by McGrew and Viega, those for 256-bit keys and 96-bit nonces.
const vectors = [
  { key: zeros(32), nonce: zeros(12), data: zeros(0), bound: zeros(0), encrypted: zeros(0), tag: hex('530f8afbc74536b9a963b4f1c4cb738b') },
  { key: zeros(32), nonce: zeros(12), data: zeros(16), bound: zeros(0), encrypted: hex('cea7403d4d606b6e074ec5d3baf39d18'), tag: hex('d0d1c8a799996bf0265b98b5d48ab919') },
  { key: hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308'), nonce: hex('cafebabefacedbaddecaf888'),
    data: hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'),
    bound: hex('feedfacedeadbeeffeedfacedeadbeefabaddad2'),
    encrypted: hex('522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662'), tag: hex('76fc6ece0f4e1768cddf8853bb2d551b') },
];

test('open reads published AES-256-GCM vectors', async t => {
  for (const { key, nonce, data, bound, encrypted, tag } of vectors) {
    const ask = example(t, './build/signing/', { KEY: key.toString('base64') });
    assert.deepEqual(await answered(await ask('/open', framed(Buffer.concat([nonce, encrypted, tag]), bound))), data);
  }
});

test('seal gives a nonce, the ciphertext and a tag, and never the same twice', async t => {
  // As `openssl rand -base64 32` prints it, with the line break.
  const key = randomBytes(32), ask = example(t, './build/signing/', { KEY: key.toString('base64') + '\n' }), bound = Buffer.from('row 7');
  for (const data of [zeros(0), Buffer.from([0, 255, 13, 10, 128]), Buffer.alloc(100_000, 'x')]) {
    const all = await Promise.all(Array.from({ length: 8 }, async () => answered(await ask('/seal', framed(data, bound)))));
    assert.equal(new Set(all.map(it => it.subarray(0, 12).toString('hex'))).size, all.length, 'each nonce is new');
    assert.equal(new Set(all.map(it => it.toString('hex'))).size, all.length);
    for (const sealed of all) {
      assert.equal(sealed.length, 12 + data.length + 16);
      const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12)).setAAD(bound).setAuthTag(sealed.subarray(-16));
      assert.deepEqual(Buffer.concat([cipher.update(sealed.subarray(12, -16)), cipher.final()]), data);
      assert.deepEqual(await answered(await ask('/open', framed(sealed, bound))), data);
    }
  }
});

test('another key, other bound bytes and any change give the same error', async t => {
  const ask = example(t, './build/signing/', { KEY: randomBytes(32).toString('base64'), OTHER_KEY: randomBytes(32).toString('base64') });
  const bound = Buffer.from('row 7'), sealed = await answered(await ask('/seal', framed(Buffer.from('text'), bound)));
  await refused(await ask('/open-other', framed(sealed, bound)), CLOSED);
  for (const other of ['', 'row 8', 'row', 'row 77']) await refused(await ask('/open', framed(sealed, Buffer.from(other))), CLOSED);
  for (let at = 0; at < sealed.length; at++) {
    const changed = Buffer.from(sealed);
    changed[at] ^= 1;
    await refused(await ask('/open', framed(changed, bound)), CLOSED);
  }
  for (const size of [0, 11, 12, 27, sealed.length - 1]) await refused(await ask('/open', framed(sealed.subarray(0, size), bound)), CLOSED);
  await refused(await ask('/open', framed(Buffer.concat([sealed, zeros(1)]), bound)), CLOSED);
});

test('an encryption key that is missing or malformed is refused, and not shown', async t => {
  for (const key of [randomBytes(16), randomBytes(31), randomBytes(33)].map(it => it.toString('base64')).concat('a'.repeat(32), 'ab'.repeat(32), randomBytes(32).toString('base64').slice(0, -1), 'not Base64')) {
    const ask = example(t, './build/signing/', { MALFORMED_KEY: key });
    for (const path of ['/seal', '/open']) await refused(await ask(path + '-malformed', framed(zeros(40))), 'expected an encryption secret of 32 bytes in Base64');
  }
  const ask = example(t, './build/signing/', { NOT_CONFIGURED: '' });
  for (const path of ['/seal', '/open']) await refused(await ask(path + '-missing', framed(zeros(40))), 'missing encryption secret');
});
