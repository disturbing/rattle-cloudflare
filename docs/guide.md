# Worker reference

[Quickstart](../README.md) · [Handlers](#handlers) · [Source proofs](#prove-it-optional) · [Runtime](#how-it-works)

## What is covered

**Live** was tried by hand on Cloudflare, **workerd** is tested on every change in Cloudflare's own runtime, and **stand-in** is tested against an
imitation of the service. **Untested** should work by its documentation, but nobody has tried it.

| Events | How | Tested |
|---|---|---|
| Origin fallback | [`pass_through_on_exception`](#origin-fallback) | workerd (opt-in and thrown error) |
| Requests, whole or streamed | `.fetch`, `.fetch_streamed` | workerd, live |
| Incoming Cloudflare metadata and manual redirects | `request_cf`, `fetch_manual` | workerd |
| Streaming tails | [`Worker::tail_stream`](#receive-streaming-traces) | workerd |
| Cron, queues, email, tail | `.scheduled`, `.queue`, `.email`, `.tail` | workerd; cron and queues: live |
| Durable Objects: requests, alarms, WebSockets | `.object`, `.websocket` | workerd, live |
| [All or nothing in a Durable Object's database](#change-a-durable-objects-tables-all-or-nothing) | `ObjectContext::batch` | workerd |
| [Long polling in Durable Objects](#wait-for-a-durable-object-signal) | `ObjectContext::wait_for_signal`, `wake_one`, `wake_all`, `waiting` | workerd |
| Workflow rollbacks | [`Steps::run_with_rollback`](#roll-back-a-workflow-step) | workerd |
| Workflows | `.workflow` | workerd, live |
| Methods for other Workers (RPC) | `.method`, `.object_method` | workerd, live |
| Work after the answer (`waitUntil`) | `wait_until`, `Response::then` | workerd, live |

| Bindings and calls | How | Tested |
|---|---|---|
| KV, R2, D1, queues, Durable Objects, service bindings, variables, secrets | `Kv`, `R2`, `D1`, `Queue`, `DurableObjects`, `Service`, `variable` | workerd, live |
| [Web Crypto](#sign-and-verify-with-web-crypto) | SHA-256, HMAC-SHA-256 and RS256 via `worker::crypto` | workerd, GitHub API stand-in |
| [Outgoing requests with a time limit](#give-an-outgoing-request-a-time-limit) | `fetch_within` | workerd |
| Streaming HTMLRewriter | [`Stream::remove_html`, `Stream::replace_html_text`](#rewrite-html-as-it-streams) | workerd |
| Streamed R2 downloads | [`R2::get_streamed`](#stream-an-r2-download) | workerd |
| Workflows | `Workflows` starts and asks; `Steps` does steps, retries, sleeps, waits for events | workerd, live |
| Methods of other Workers and of Durable Objects, and serving them (RPC) | `Binding`, `DurableObjects::call`, `Worker::method`, `Worker::object_method` | workerd, live |
| Workers AI, AI Gateway | `Ai`: `run`, `run_streamed`, `gateway` | stand-in, live |
| Vectorize, Images | `Binding` | live: upsert, query and get; size and format, and making one smaller |
| Cache, rate limits, static assets | `Cache`, `RateLimit`, `Service` | workerd; cache and rate limits: live; assets: stand-in |
| Worker Loaders | [`WorkerLoader::fetch`](#load-a-child-worker) | workerd |
| Workers for Platforms | `Dispatch` | stand-in |
| Inbound TCP | [`Worker::connect`](#accept-a-connection) | workerd service binding |
| TCP, WebSockets to and from other servers | `Tcp`, `WebSocket` | workerd, live |
| Analytics Engine | `Binding` | workerd |
| [Version metadata](#verify-version-metadata-on-cloudflare) | `Binding::new("VERSION").get("id")` | workerd, live |
| Containers | [Echo example](../examples/containers) via `DurableObjects::fetch` | local Wrangler with Docker |
| Hyperdrive | [PostgreSQL example](../examples/postgres) via `pg` and `Binding` | workerd with local PostgreSQL 16 |
| Raw Hyperdrive connection | `Tcp::hyperdrive` | untested |
| mTLS certificates, VPC services | `Service`, as they have only `fetch` | untested |
| AI Search, Stream, Browser, email sending, Pipelines, K2, Secrets Store, Flagship, and others | `Binding`, by the names in Cloudflare's documentation | untested |

`Binding` calls any method that takes and gives JSON, bytes, streams or responses:

```rust
let matches = Binding::new("INDEX").call("query", vec![vector, options]).json()?;
```

It can't pass a function, so an API that takes a callback needs support of its own, as Workflows have.

## Handlers

### Verify version metadata on Cloudflare

On 2026-12-28, a temporary Worker running the [isolated version handler](../examples/platform/version/main.rs)
returned HTTP 200 for `GET /version`. The JSON string matched the version UUID
that Wrangler reported for the active deployment. The handler uses the same
`Binding::new("VERSION").get("id").json()` call as the platform example.
Rattle also checked the handler's source. Only the ID field was tested live.

To reproduce the check with your account, use a new, unused Worker name.
Build from the repository root and put a temporary Wrangler configuration
in `examples/platform/version/build/wrangler.json`.

```sh
node bin/rattle-cloudflare.mjs build examples/platform/version/main.rs --out examples/platform/version/build
```

```json
{
  "name": "replace-with-a-unique-test-name",
  "main": "shim.mjs",
  "compatibility_date": "2026-12-17",
  "workers_dev": true,
  "preview_urls": false,
  "version_metadata": { "binding": "VERSION" }
}
```

Deploy only that configuration with `npx wrangler deploy --config examples/platform/version/build/wrangler.json`.
Check `npx wrangler deployments status --name YOUR_TEST_NAME`, then request
`/version` on the printed workers.dev URL. Compare the JSON string with the
active version ID. A new route can briefly return HTTP 404 with [error 1042](https://developers.cloudflare.com/workers/observability/errors/)
before it reaches the Worker. That happened on the first attempt.

After each attempt, including a failure, run `npx wrangler delete YOUR_TEST_NAME`
and verify that `npx wrangler deployments list --name YOUR_TEST_NAME` reports
the Worker missing. Both temporary Workers used for this check were removed.
No custom routes or application data were needed. Deployment and requests
use the account's quota. See [Cloudflare's version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/).

### Request metadata and redirects

Use `request_cf` to read a string field from the incoming request's
[`cf` object](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties).
The value comes from the current event. It is independent of HTTP headers.
Missing fields, non-string values and events without a request give `Ok(None)`.

```rust
use worker::{Error, Request, Response, fetch_manual, request_cf};

fn inspect() -> Result<Response, Error> {
    let country = request_cf("country")?.unwrap_or(String::from("unknown"));
    let reply = fetch_manual(&Request::get("https://upstream.example/hello"))?;
    Ok(Response::text(200, &format!("Visitor country {} · upstream status {}", country, reply.status)))
}
```

`fetch` follows redirects. `fetch_manual` returns the first response, including
its status, body and `location` header when present. Check the destination
before sending credentials in a follow-up request. Both calls buffer the body.

The [KV example](../examples/kv-json/src/users.rs) returns the visitor's
country and city at `/location`, with JSON `null` for unavailable values.
The [local tests](../test/request.test.mjs) provide an upstream redirect for
`/redirect` and compare it with the same request through `/proxy`.

### Give an outgoing request a time limit

`fetch` has no time limit of its own, so a server that never answers holds the request. `fetch_within` takes
one in milliseconds, from 1 to 2,147,483,647. It covers the response's head and its whole body, redirects included.
When it runs out, the outgoing request is aborted and you get `FetchError::TimedOut`. A network error or a limit
out of range gives `FetchError::Failed` with the host's message.

```rust
use worker::{FetchError, Request, Response, fetch_within};

fn proxy(upstream: &Request) -> Response {
    match fetch_within(upstream, 5000) {
        Ok(response) => response,
        Err(FetchError::TimedOut) => Response::text(504, "the upstream took too long"),
        Err(FetchError::Failed(error)) => Response::text(502, &error.0),
    }
}
```

A timeout doesn't tell whether the server acted on the request. Repeat it only if doing it twice is harmless.
The [workerd tests](../test/fetch.test.mjs) cover a server that sends no head and one that stalls in the body.

### Other events

`serve` is for a Worker that only answers requests. `Worker` takes a handler for each kind of event:

```rust
fn main() {
    Worker::new()
        .fetch(handle)
        .scheduled(tick)
        .queue(consume)
        .object("Counter", count, ring)   // a Durable Object: its requests, and its alarm
        .run();
}
```

There are also `.workflow("Order", order)`, `.email(receive)`, `.tail(watch)`, `.websocket(..)` for a Durable Object, and
`.fetch_streamed(handle)`, which gives a request's body in parts.

### Origin fallback

A Worker in front of a public origin can call `worker::pass_through_on_exception()?`
before answering. See [`GET /public`](../examples/platform/src/main.rs). A normal
response, including an explicit 5xx, still reaches the client. If the Worker fails
before answering, the host rethrows the error so Cloudflare can try the origin.
Without opt-in the host returns its usual 500.

Only enable this where bypassing the Worker is safe. Keep authentication and
authorization routes closed. Cloudflare [cannot replay a consumed body](https://developers.cloudflare.com/workers/runtime-apis/context/#passthroughonexception).
The helper returns an error if the body has already been consumed. Prefer
bodyless requests and handle origin fetch failures explicitly.

### Load a child Worker

Add `"worker_loaders": [{ "binding": "LOADER" }]` to Wrangler and pass
a JavaScript module and a separate request to the [Dynamic Worker](https://developers.cloudflare.com/dynamic-workers/).

```rust
let source = "export default { fetch() { return new Response('ok'); } };";
let child = Request::get("https://child.example/");
WorkerLoader::new("LOADER").fetch("2026-12-17", source, &child)
```

The module receives no parent bindings and its global outbound access is
disabled. Only pass the request fields it needs. The [platform example](../examples/platform/src/main.rs)
uses fixed source and sends just the body to `/child`. Its workerd test checks
the response bytes, status, headers and absence of the parent's KV binding.

### Change a Durable Object's tables, all or nothing

`object.batch` runs statements in order in one transaction (`transactionSync`). If one fails, none of them happens and the
call gives its error. With several `object.sql` calls, or several statements in one, what ran before the failure stays.
So keep a step of a migration and the note that it has run in one batch.

```rust
object.batch(&[
    ("INSERT INTO steps VALUES (?)", vec![Value::Integer(2)]),
    ("ALTER TABLE notes ADD COLUMN author TEXT", vec![]),
    ("CREATE INDEX notes_by_author ON notes (author)", vec![]),
])?;
```

If `steps` has a primary key and another request has already run step 2, the first statement fails and nothing is changed.
`batch` gives no rows. `BEGIN` and `SAVEPOINT` aren't allowed in a Durable Object's SQL.

### Wait for a Durable Object signal

Use a long poll when a client needs one notification. The [events example](../examples/events/src/main.rs)
forwards `/signals/<object>/<topic>` to a named Durable Object. While one fetch
handler waits, another request can run on the same object.

```rust
if object.wait_for_signal("work", 30000)? {
    // Recheck the durable queue for new work.
}
```

Run `npm run build:events` and `npx wrangler dev --config examples/events/wrangler.jsonc`.
In one terminal, start a wait.

```sh
curl http://localhost:8787/signals/inbox/work
```

In another terminal, confirm that the request is waiting before sending a signal.

```sh
curl 'http://localhost:8787/signals/inbox/work?waiting'
curl -X POST http://localhost:8787/signals/inbox/work
```

| Request | ObjectContext method | Result |
| --- | --- | --- |
| GET | `wait_for_signal(topic, timeout_ms)` | `true` on wake, `false` on timeout. The demo returns `signalled` or `timeout`. |
| GET with `?waiting` | `waiting(topic)` | Current number of waiters |
| POST | `wake_one(topic)` | Wakes the oldest waiter and returns whether one was present |
| PUT | `wake_all(topic)` | Wakes all current waiters and returns their count |

The demo accepts `?timeout_ms=0` through `30000` and defaults to 30 seconds.
The library accepts up to 2,147,483,647 ms. Zero returns immediately.
A signal sent before a wait is lost. Waiters are local to one live object
and topic. Keep important data in storage and check it again after wake or
reconnect. Each pending request holds a suspended Wasm instance. Authenticate
clients and limit concurrency before exposing these demo routes.

Use a [compatibility date of 2026-11-17 or later](https://developers.cloudflare.com/workers/runtime-apis/request/#properties)
or enable `enable_request_signal` on earlier supported runtimes. A foreground
`DurableObjects::fetch` forwards client cancellation. When workerd reports
a disconnect, the object removes the waiter and clears its timer. An interrupted
wait returns an error if the handler can still run. A proxy that keeps the
connection open can delay detection, so always set a finite timeout.

The [HTTP tests](../test/signals.test.mjs) use local workerd, including a real
TCP reset. The Rattle checker covers the handler's source safety. It does
not prove queue ordering, cancellation, timing or delivery in the JavaScript host.

### Sign and verify with Web Crypto

The [signing example](../examples/signing/src/main.rs) accepts `POST /webhook`.
It checks the raw body against GitHub's `X-Hub-Signature-256` header before
creating a short-lived [GitHub App JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/obtaining-a-json-web-token-jwt-for-a-github-app).
It uses the token once for `GET https://api.github.com/app`, refuses redirects
and returns only `verified` on success. It never sends the token or GitHub's
reply back to the caller.

Try it locally without an account or credentials from the repository root.

```sh
npm run build:signing
node bin/rattle-cloudflare.mjs build test/signing/main.rs --out test/build/signing
node --test test/signing.test.mjs
```

The tests use GitHub's [published webhook example](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries),
generate disposable RSA keys, and intercept outbound requests. The separate
`test/signing` fixture exposes test operations. Only deploy the example in
`examples/signing`.

| Function in `worker::crypto` | Result on success |
| --- | --- |
| `sha256(data)` | 32 digest bytes |
| `hmac_sha256(secret, data)` | 32 MAC bytes using the UTF-8 secret |
| `verify_hmac_sha256(secret, data, signature)` | Boolean from Web Crypto verification of a raw MAC |
| `sign_rs256(secret, data)` | Raw RSA signature with SHA-256 |
| `seal(secret, data, bound)` | A 12-byte nonce, the ciphertext and a 16-byte tag, encrypted with AES-256-GCM |
| `open(secret, sealed, bound)` | The bytes that were sealed |
| `base64url(data)` | URL-safe text without padding for JWT parts |

Pass a binding name as `secret`. The host imports each key as non-extractable
with only the needed permission. Keep binding names fixed in trusted code.
[Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)
handles signing and verification. Invalid signatures return `Ok(false)`.
Configuration and key import failures return `Err`.

`seal` and `open` take a secret of 32 random bytes in standard Base64, such as
`openssl rand -base64 32` prints. The host makes a new random nonce for each
`seal`. `bound` is authenticated but neither encrypted nor stored. Name in it what
the data belongs to, such as a table and a row, and `open` refuses the data
anywhere else. A wrong key, other `bound` bytes and changed data all return the
same `Err`. To change the key later, store beside the sealed data which secret
sealed it. With random nonces, seal at most 2^32 times with one key
([NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)).

For your own GitHub App, set `GITHUB_CLIENT_ID` to its client ID and store
`WEBHOOK_SECRET` and `GITHUB_PRIVATE_KEY` as Worker secrets. The RSA private key
must be an unencrypted PKCS#8 PEM with real line breaks. If the downloaded PEM
starts with `BEGIN RSA PRIVATE KEY`, convert it locally. This command sends
the converted key directly to Wrangler for the configured Worker.

```sh
openssl pkcs8 -topk8 -nocrypt -in /secure/path/app.pem | npx wrangler secret put GITHUB_PRIVATE_KEY --config examples/signing/wrangler.jsonc
```

Keep key files outside the repository. Never log authorization headers, tokens,
or secret values. Signature validation alone allows replay. Before adding
side effects, deduplicate webhook deliveries and authorize the requested action.

### Roll back a Workflow step

Use `.workflow_with_rollback("Order", order, release)` to register the
compensating handler and `steps.run_with_rollback("hold", work)` to opt in a
specific step. Ordinary `run` and `run_with` steps stay unchanged.

If a later step fails, [Cloudflare calls the rollback handler](https://developers.cloudflare.com/changelog/post/2026-06-16-rollback-options/)
in a fresh Rattle invocation. Use `action.id`, `action.step`, `action.error`
and the optional `action.output`. Keep compensation idempotent so retries
can safely repeat it. Choose distinct step names and handle missing output.

The [platform example](../examples/platform/src/main.rs) records the receipt
of a released hold in KV. POST `{"refuse":true}` to `/orders/cancelled` to
trigger the failure. The [test](../test/platform.test.mjs) checks the saved
receipt and the original failure.

### Receive streaming traces

Use `.tail_stream(trace)` to receive one JSON record at a time. A producer
sends an onset, subsequent events and an outcome, all sharing an
`invocationId`. Each callback starts a fresh Rattle invocation. Use the ID
to correlate records and avoid logging complete events that might include
sensitive request data.

The [platform test](../test/platform.test.mjs) sets `streamingTails: ['main']`
on a second Worker in Miniflare and matches the onset and outcome IDs.
The sample stores the most recent ID per event kind for demonstration.
For batched traces, keep using `.tail(watch)`.

### Accept a connection

Register `Worker::new().connect(echo).run()` to handle a socket forwarded by
another Worker. The [platform example](../examples/platform/src/main.rs)
echoes bytes until the peer closes.

```rust
fn echo(connection: Connection) -> Result<(), Error> {
    while let Some(bytes) = connection.socket.read()? {
        connection.socket.write(&bytes[..])?;
    }
    Ok(())
}
```

Use `env.BACKEND.connect("echo:1234")` on the calling Worker's service binding.
The [workerd test](../test/platform.test.mjs) runs both Workers and checks a
binary round trip. The socket belongs to the event, so complete all writes
before returning. The host also passes through `local_address`, `remote_address`
and `protocol`. Public ingress needs [Spectrum](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/).
The test covers TCP over a service binding only.

### Rewrite HTML as it streams

POST HTML to `/html` in the [platform example](../examples/platform/src/main.rs).
Cloudflare’s [HTMLRewriter](https://developers.cloudflare.com/workers/runtime-apis/html-rewriter/)
removes draft elements and replaces the contents of every heading. It escapes
replacement text, so a literal `<` appears as text in the browser.

```rust
let page = body.remove_html(".draft")?.replace_html_text("h1", "Rattle <Workers> & friends")?;
Ok(Response::stream(200, "text/html; charset=utf-8", page))
```

Each call consumes an unread stream and returns another one. The HTML stays
in the host. The two operations expect UTF-8 and do not sanitize the rest of the page.

### Stream an R2 download

Use `get_streamed` to forward an object without copying its bytes into Wasm.
The [storage example](../examples/storage/src/main.rs) serves the same key
through `/files/KEY` (buffered) and `/downloads/KEY` (streamed).

```rust
let Some(object) = R2::new("FILES").get_streamed(key)? else {
    return Ok(Response::text(404, "no such file"));
};
let kind = if object.content_type.is_empty() { "application/octet-stream" } else { object.content_type.as_str() };
Ok(Response::stream(200, kind, object.body))
```

An empty object still has a body. Only a missing key gives `None`.
To process chunks yourself, call `object.body.next()?` until it returns
`None`, or call `object.body.cancel()?` to stop early. Once you start
reading, you can no longer pass that stream to `Response::stream`.

### Methods for other Workers (RPC)

```rust
fn main() {
    Worker::new()
        .fetch(handle)
        .method("default", "add", add)                    // env.MATHS.add(1, 2) in JavaScript
        .method("Admin", "whoami", whoami)                // for bindings with "entrypoint": "Admin"
        .object("Counter", count, ring)
        .object_method("Counter", "increment", increment) // on a Durable Object
        .run();
}

fn add(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Json(Json::int(arguments.int(0)? + arguments.int(1)?)))
}
```

A method takes JSON, bytes, dates and streams, and gives JSON, bytes, a stream or a response. An error reaches the caller as its
message. `arguments.props` is what the caller's binding was configured with, so a method can trust it. Build with `--entrypoint default
--entrypoint Admin --object Counter`. From Rattle, call a method with `Binding::new("MATHS").call("add", vec![..]).json()?`, or on an
object with `DurableObjects::new("COUNTERS").call("name", "increment", vec![..]).json()?`. [`examples/rpc`](../examples/rpc/src/handlers.rs) has all of it.

#### Forward a callback or an RPC target

Register `.method_with_references("default", "forward", forward)` for a method
that accepts top-level JavaScript functions and `RpcTarget` objects. Return
`Ok(Answer::Reference(0))` to pass the first argument back. The host checks
the actual argument slot and duplicates its RPC handle. A JSON object such
as `{"$rpc":0}` cannot select a different slot or create a handle.

```js
const callback = await env.MATHS.forward(n => n * 3);
try {
  return await callback(7);
} finally {
  callback[Symbol.dispose]();
}
```

The [caller owns the returned stub](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/).
Normal `.method()` registrations keep rejecting references. This API forwards
an existing argument. It does not define new remote functions in Rattle or
support references inside records or arrays.

#### Bytes inside RPC results

Use `Answer::JsonWithBytes` to return a record or list containing binary data to JavaScript.
An object with just `{"$bytes": 0}` refers to the first byte buffer, `{"$bytes": 1}` to the second, and so on.
The JavaScript caller gets a `Uint8Array` at each of those positions.

```rust
fn attachment(arguments: Arguments) -> Result<Answer, Error> {
    let file = Json::object(vec![("$bytes", Json::int(0))]);
    let result = Json::object(vec![("name", Json::text("data.bin")), ("file", file)]);
    Ok(Answer::JsonWithBytes(result, vec![Vec::from(arguments.bytes(0)?)]))
}
```

The [`bundle` example](../examples/rpc/src/handlers.rs) reuses the incoming `arguments.values` and
`arguments.blobs`. A missing or invalid index rejects the call. Reserve single-key `$bytes` objects
for these references. Use `Answer::Json` to return them literally.

When calling a binding from Rattle, choose `send_with_bytes()` to keep nested binary data.
The [`relay` method](../examples/rpc/src/handlers.rs) forwards the resulting `Answer::JsonWithBytes`
to JavaScript. The first element holds the JSON and the second holds the byte buffers in
index order. Ordinary numeric lists stay lists. A result with a literal single-key `$bytes`
object is rejected in this mode to avoid confusing it with a buffer reference.

`send()` and `json()` keep their existing behavior for nested bytes, converting them to lists
of numbers. Top-level bytes still use `Answer::Bytes` with both send methods.

### Work after the answer (`waitUntil`)

```rust
wait_until(log_visit, path.as_bytes().to_vec());   // anywhere: a request, a method, a cron, a helper
Response::text(202, "accepted").then(send_mail, body)
```

- Nobody waits for this work, and an error in it is logged without changing the answer. The jobs run one after another, whatever fails before.
  After a panic, though, nothing more of the event runs.
- From the call of `wait_until` on, the event goes on even if the client leaves. Without it, Cloudflare cancels a request whose client left,
  between any two calls: put writes that belong together after a `wait_until`, or in it. `.then` starts to count at the response.
- Cloudflare stops the work 30 seconds after the response, or after the client left. Send what is longer, or must not be lost, to a `Queue`.

### Names for the build

Name the class of each Durable Object and Workflow to the build as well, with `--object Counter` and `--workflow Order`. Every event starts from the same clean state, so what an
object must remember across restarts goes in its storage. [`examples/events`](../examples/events/src/main.rs) has all of these, and
[`examples/chat`](../examples/chat/src/main.rs) has WebSockets, and [`examples/platform`](../examples/platform/src/main.rs) has the rest.

## Prove it (optional)

### What the verdict covers

| Layer | Evidence | Remaining limits |
| --- | --- | --- |
| Rattle handlers | [Source checks](../.github/workflows/check.yml) for 13 entry points, including all ten examples | No panics or undefined behavior under the printed assumptions. Functional properties require explicit contracts. |
| Event delivery | [Model](../check/serve.rs) checks each registered handler with arbitrary input | Actual routing, callback order and deferred execution live outside the model. |
| JavaScript host and bindings | [Workerd tests](../test), including [signals](../test/signals.test.mjs) and [signing](../test/signing.test.mjs) | These tests cover selected cases. [Service coverage](#what-is-covered) distinguishes live tests, stand-ins and gaps. |
| Deployed Wasm | Runtime tests and Wrangler bundle checks | [Rattled’s Wasm proof inventory](https://github.com/disturbing/Rattled/blob/main/rattle/compiler/backend/wasm/PROOF.md) covers parts of the compiler. Whole-module generation, `wasm-opt` and host execution remain outside the verdict. |

### Check your Worker

This works on Macs with Apple silicon and on x86-64 Linux. Install the compiler with the recorded proofs of its library, about 3 GB on disk:

```sh
curl -fsSL https://github.com/disturbing/rattle/releases/download/toolchain-22a629a34/install.sh | RATTLE_PROOFS=1 sh
npx rattle-cloudflare check src/main.rs
```

This proves that your Worker's source never panics, whatever the request is and whatever the host answers: no wrong index, no overflow, no
`unwrap` that fails. If something can panic, it names the line. It is separate from the build, which proves nothing and stays fast.

**Rules of your own** go on functions in a `.rt` module that starts with `#![dialect(Rust)]`, as in [`examples/rules`](../examples/rules/src/limits.rt):

```rust
pub fn page_size(asked: u32) -> u32
    ensures in_range { 1 ≤ result × result ≤ 100 }
{
    asked.max(1).min(100)
}
```

**Check the response too.** The [example handler](../examples/rules/src/handler.rt)
places this rule on the value it returns. Here `⊎` means “or”.

```rust
ensures status_code { result.status ≡ 200 ⊎ result.status ≡ 404 }
```

Run `npm run check:examples` from the repository root. The checker runs on
the same Rattle sources as the normal builds of KV, rules, storage, events,
chat, platform, RPC, signing, PostgreSQL and Containers. It also checks the starter,
the isolated version handler and the Rattle benchmark. The two intentional failures
live only in the KV and RPC test wrappers. CI checks that the prover rejects
both. A successful check covers the source and its stated contracts. It
does not verify service behavior or the generated module.

The status proof uses the
[contracts for `Response::new` and `Response::text`](../worker/src/response.rt)
to show that each constructor keeps the status it receives. Change the
handler's `Response::text(200, …)` to `Response::text(500, …)` and the check
rejects that return. The rule limits the possible statuses. It leaves open
which paths get each one and what the client receives after the host runs.

- **It covers the source,** not the Wasm file, `wasm-opt` or the host. It reads the library as x86-64 programs use it. WebAssembly has its own
  version of one part, `mul_add` for floats, which `sin`, `exp` and others use, and no proof covers that. It doesn't cover running out of stack, memory or time either.
- **Each pass lists what it assumes,** such as the simple stand-in that it uses for `serve`.
- **Check JSON conversions.** You can construct [owned JSON values](../worker/src/json_value.rs) with
  `Json::text`, `Json::int` and `Json::object`, then inspect them with `get`, `at`, `as_text` and `as_bool`.
  Handle `None` for missing keys, out-of-range indices and unexpected types. For example, `value.as_text().unwrap_or("missing")`
  supplies a fallback when the value is a number.
- **Parsing and binding calls** can also be checked. Both `Json::parse` and `JsonRef::parse` handle arbitrary input.
  Handle conversion failures from `as_i64()` and errors from `Binding` calls. For example,
  `reply.unwrap_or(Json::Null).write()` can serialize a fallback if the host fails.
  The proof checks source safety for every host reply. It leaves JSON conformance and service behavior to tests.
- **Check event handlers** with `Worker::new().fetch(handle).queue(consume).run()`.
  The [proof model](../check/serve.rs) calls each of `fetch`, `fetch_streamed`, `scheduled`, `queue`,
  `email`, `connect`, `tail_stream` and `tail` separately with arbitrary event data. It shares the [input decoders](../worker/src/incoming.rs)
  with the real Worker. The model checks the handlers even if a later registration replaces one.
  Runtime dispatch, ordering and invoking deferred callbacks remain outside the proof.
  The same model checks Durable Objects, WebSocket messages and closes,
  Workflow steps and rollbacks, RPC methods and `wait_until` jobs.
  The [runtime router](../worker/src/dispatch.rs) and the deferred job scheduler
  use stored function pointers and remain unproved.
- **The first check takes about a minute,** and one after an edit 7 to 14 seconds.

## Good to know

- **D1 numbers** pass through JavaScript: an integer beyond 2^53 is refused, and a whole `REAL` such as 2.0 comes back as an integer.
- **Memory:** an isolate has 128 MB for all its requests. Each running request's instance has a stack of 1 MiB and a heap.
- **Checked as it runs.** A wrong index or an overflow ends the request with a 500, as code is in Rattle's Rust dialect. The build refuses a
  `.rt` file without `#![dialect(Rust)]`, where they would go unnoticed.
- **Check the proof scope** before relying on a verdict. [See the coverage table](#what-the-verdict-covers).

## How it works

1. `bin/compile.sh` compiles the `worker` crate and the app to WebAssembly, with the library that comes compiled with the compiler.
2. `wasm-opt` optimizes the module.
3. `runtime/host.mjs` runs the module's `main` once for each event, in an instance as good as new: a finished one is
   put back exactly as it was before it is used again, and one that panicked never is.
4. The program asks for its event, KV, `fetch` and the rest over descriptor 3, with ordinary `read` and `write` calls. A read suspends the
   program (JSPI) until the promise resolves, so Rattle code blocks and the isolate doesn't.

`toolchain.json` pins one [release of `disturbing/rattle`](https://github.com/disturbing/rattle/releases/tag/toolchain-22a629a34) by the SHA-256 of its archives:
the compiler, its WebAssembly backend and the library. Only `bin/compile.sh` knows how the compiler is called.
