# rattle-cloudflare

Write [Cloudflare Workers](https://developers.cloudflare.com/workers/) in [Rattle](https://github.com/disturbing/rattle).

Unofficial: not affiliated with or endorsed by Cloudflare or Anthropic. Early prototype.

```rust
use worker::{Kv, Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match Kv::new("USERS").get(request.path()) {
        Ok(Some(value)) => Response::new(200, "text/plain", value),
        Ok(None) => Response::text(404, "no such user"),
        Err(error) => Response::text(500, &error.0),
    }
}
```

## Try it

| Needs | Minimum | Tested with |
|---|---|---|
| **workerd** | **1.20250521.0** (21 May 2025), the first with JSPI | 1.20250521.0 and 1.20261217.1 |
| `compatibility_date` | `2025-05-21`, so that an older workerd refuses to start | `2026-12-17` |
| Wrangler | any with that workerd or a later one | 4.177.0 |
| Node, for building | 22.19.0, as Wrangler | 22.19.0 and 26 |

Workers deployed to Cloudflare always run on a new enough workerd. The minimum matters for local and self-hosted ones.

On x86-64 Linux with AVX2 the compiler runs directly. Elsewhere it runs in Docker for now.

```sh
npm install
npm test                # builds the examples and tests them in workerd
npm run dev             # wrangler dev
npm run deploy:check    # wrangler deploy --dry-run
```

`rattle-cloudflare build src/main.rs --out build` writes `app.wasm`, `host.mjs` and `shim.mjs`. Point `main` in
`wrangler.jsonc` at `build/shim.mjs`, and `wrangler dev` and `wrangler deploy` work as for any Worker. Wrangler can also run the
build itself, through its `build.command`.

## Other events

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

Name each Durable Object's class to the build as well, with `--object Counter`. Every event starts from the same clean state, so what an
object has to remember goes in its storage. [`examples/events`](examples/events/src/main.rs) has all of these, and
[`examples/chat`](examples/chat/src/main.rs) has WebSockets.

## How it works

1. `bin/compile.sh` compiles the `worker` crate and the app to MIR, and the MIR to WebAssembly.
2. `wasm-opt` optimizes the module.
3. `runtime/host.mjs` runs the module's `main` once for each event, in an instance as good as new: a finished one is
   put back exactly as it was before it is used again, and one that panicked never is.
4. The program asks for its event, KV, `fetch` and the rest over descriptor 3, with ordinary `read` and `write` calls. A read suspends the
   program (JSPI) until the promise resolves, so Rattle code blocks and the isolate doesn't.

`toolchain.json` pins the compiler, the library and the WebAssembly backend by SHA-256. All come from releases of
`disturbing/rattle`. Only `bin/compile.sh` knows which backend it is.

## Status

- **Works:** requests and responses, work after a response (`Response::then`), cron events, queues (sending and taking),
  Durable Objects (key-value and SQL storage, alarms, WebSockets that stay open while the object sleeps), service bindings,
  `fetch` and several at once with `fetch_all`, KV and R2 `get`/`put`/`delete`/`list`, R2 ranges, D1 queries and batches,
  variables and secrets, logs, the clock, random bytes.
- **Not yet:** streaming bodies, WebSockets outside a Durable Object, RPC, Workers AI.
- **Never, as Workers lack them:** threads and raw system sockets.
- **D1 numbers** pass through JavaScript: an integer beyond 2^53 is refused, and a whole `REAL` such as 2.0 comes back as an integer.
- **Memory:** an isolate has 128 MB for all its requests. Each running request's instance has a stack of 1 MiB (`--stack-size`) and a heap.
- **Not proved.** The backend is an interim, unproved one (rattle-wasm 0.1.0, by its own authors, Apache-2.0), and `wasm-opt` and
  the host are unproved too. The plan is a proved backend in `disturbing/rattle`.

## License

Apache-2.0.
