---
name: rattle-worker
description: Write, run, debug and deploy this Cloudflare Worker, which is written in Rattle (Rust-like, in src/*.rs). Use for any change to its code, its bindings (KV, D1, R2, Durable Objects, queues, Workflows, AI, cron) or wrangler.jsonc.
---

# A Cloudflare Worker in Rattle

`src/main.rs` compiles to WebAssembly, which Wrangler runs. Never edit `build/`: it is written again at every change.

## The loop

1. Run `npm run dev` in the background, and read the address after `Ready on`.
2. Edit `src`. The change is live in some seconds, without a restart. Local KV, D1, R2 and Durable Object data stays, and open WebSockets
   close, so a client has to connect again.
3. Ask the address with `curl`. If the code doesn't compile, every answer is a 500 with the compiler's message. Fix it and ask again.
4. `npx wrangler deploy --dry-run` does the optimized build, and exits with an error if the code doesn't compile.
   Run `npm run deploy` only if the user asked for a deploy.

Windows x64 with AVX2 builds natively. Windows ARM64 and Intel Macs need Docker. On Linux, `xz` has to be installed.

## The language

Write ordinary Rust: traits, generics, closures, iterators, `?`, `format!`, `derive`, `HashMap` and the rest of `std` work.

- There are no crates: no `serde`, `tokio`, `worker` from crates.io or `wasm-bindgen`. Here `worker` is another library, with the names below.
- Calls block: write `kv.get("k")?`, with no `async` or `.await`. Other requests run meanwhile. Use `fetch_all` for requests at the same time.
- Name files `.rs`, not `.rt`: the build checks no proofs, and only `.rs` code panics on a wrong index or an overflow.
- No threads and no files. `println!` and `eprintln!` go to the log, which `npm run dev` shows.
- Every event starts from a clean state. A `static` or a global keeps nothing, so store what has to last.
- `Json::parse(&text)?` reads JSON, and `.write()` makes it. `JsonRef::parse(&text)?` is faster if you only read: it borrows from the text.
- `&vec[..]` gives the bytes of a `Vec<u8>`. A `worker::Error` is a message: `Error(String::from("why"))`, and `error.0` reads it.

## An event for each handler

```rust
use worker::{Error, Kv, Request, Response, Scheduled, Worker};

fn main() {
    Worker::new().fetch(handle).scheduled(tick).run();
}

fn handle(request: Request) -> Response {
    match route(&request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Response, Error> {
    let users = Kv::new("USERS");
    match (request.method.as_str(), request.path()) {
        ("GET", path) => match users.get(path)? {
            Some(value) => Ok(Response::new(200, "text/plain", value)),
            None => Ok(Response::text(404, "no such user")),
        },
        ("PUT", path) => {
            users.put(path, &request.body[..])?;
            Ok(Response::text(201, "saved"))
        }
        _ => Ok(Response::text(405, "GET or PUT")),
    }
}

fn tick(event: Scheduled) -> Result<(), Error> {
    Kv::new("USERS").put("last-run", event.cron.as_bytes())
}
```

Others: `.queue`, `.email`, `.tail`, `.fetch_streamed`, `.object("Room", handler, alarm)`, `.websocket("Room", message, close)`,
`.workflow("Order", handler)`.

## After the answer

`wait_until(work, bytes)` in any handler, or `.then(work, bytes)` on a response, runs `fn work(bytes: Vec<u8>) -> Result<(), Error>` once the
answer is sent. Its errors are only logged.

- If the client leaves, Cloudflare cancels the request between any two calls, unless `wait_until` was called before. So call it before writes
  that must all happen.
- It has 30 seconds. Use a `Queue` for longer work, and for work that must not be lost. A queue can deliver a message twice: call
  `message.ack()?` once one is done, and make handling it twice harmless.
- A stream that isn't read to the end or passed on keeps one of the event's six connections: call `stream.cancel()?`.

## Methods for other Workers (RPC)

`.method("default", "add", add)` is what JavaScript calls as `env.MATHS.add(1, 2)`; `.object_method("Room", "join", join)` is on a Durable Object
that `.object` also names. The handlers:

```rust
fn add(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Json(Json::int(arguments.int(0)? + arguments.int(1)?)))
}

fn join(room: &ObjectContext, arguments: Arguments) -> Result<Answer, Error> {
    room.put("last", arguments.text(0)?.as_bytes())?;
    Ok(Answer::Json(Json::Null))
}
```

Add `--entrypoint default` (or its name) to the build command. `arguments.props` comes from the caller's binding and can be trusted; the
arguments can't. Functions can't be passed.

## Bindings

Name the binding in `wrangler.jsonc`, and use that name in the code. `wrangler.jsonc` has an example of each common one.

| What | In Rattle |
|---|---|
| KV, R2, D1, queues | `Kv`, `R2`, `D1` (`query`, `execute`, `batch`), `Queue` |
| Durable Objects | `DurableObjects::new("ROOMS")`: `.fetch(name, &request)`, `.call(name, method, vec![..]).json()?`; inside, `ObjectContext` |
| Tables of a Durable Object | `object.sql("SELECT ..", &[..])?` gives rows. `object.batch(&[("..", vec![..]), ..])?` runs statements all or nothing, as for a migration. |
| Long polling | In a Durable Object fetch, `object.wait_for_signal("topic", 30000)?`. Wake with `wake_one` or `wake_all`. Signals are ephemeral. |
| Methods of another Worker | `Binding::new("MATHS").call("add", vec![..]).json()?` |
| Variables and secrets | `variable("NAME")?` |
| Web Crypto | `worker::crypto::{sha256, hmac_sha256, verify_hmac_sha256, sign_rs256, seal, open, base64url}`. Pass a fixed secret binding name. `seal` and `open` are AES-256-GCM, with a secret of 32 bytes in Base64. See `examples/signing`. |
| Workflows | `Workflows` starts them, `Steps` does the steps |
| Workers AI | `Ai::new("AI").run(model, input, None)?` |
| Other Workers, HTTP, TCP | `Service`, `fetch`, `fetch_within(&request, milliseconds)` for a time limit, `Tcp` |
| JSON | `Json::parse`, `Json::object`, `.write()` |
| Any other binding | `Binding::new("INDEX").call("query", vec![..]).json()?`, with the method names of Cloudflare's documentation |

A Durable Object or a Workflow has to be named in three places, or it isn't found: the code, `wrangler.jsonc`, and the build
command there (`--object Room`, `--workflow Order`).

Look up a signature in `node_modules/rattle-cloudflare/worker/src/` instead of guessing. `node_modules/rattle-cloudflare/examples/`
has a working program for each feature, and the README there says what is tested and what isn't supported.

## Cloudflare's own advice

For limits, prices and configuration, use Cloudflare's skills or documentation. Their JavaScript code doesn't apply here, though its
method names do. Stay with Wrangler: `cf migrate` hasn't been tried with Rattle.
