import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, verify } from 'node:crypto';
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
