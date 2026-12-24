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

## Start a project

```sh
npx github:disturbing/rattle-cloudflare init my-worker
cd my-worker
npm install
npm run dev       # compiles, runs it here, and does so again after every change in src
npm run deploy
```

Wrangler runs the compiler itself, through `build.command` in `wrangler.jsonc`. A change shows up in some seconds without
a restart, and what is in KV, D1 and Durable Objects stays. Open WebSockets close. While the code doesn't compile, every answer has the
compiler's message. For `wrangler dev` the module isn't optimized, so it builds faster and is larger and slower.

The project has a skill that teaches coding agents to write Rattle Workers, in `.claude/skills` and `.agents/skills`. Cloudflare's own skills,
for its products, are separate: `npx skills add https://github.com/cloudflare/skills`.

Wrangler and `cf` can't start from another's template, so `init` is a command of this package.

## Try it


| Needs | Minimum | Tested with |
|---|---|---|
| **workerd** | **1.20250521.0** (21 May 2025), the first with JSPI | 1.20250521.0 and 1.20261217.1 |
| `compatibility_date` | `2025-05-21`, so that an older workerd refuses to start | `2026-12-17` |
| Wrangler | any with that workerd or a later one | 4.177.0 |
| Node, for building | 22.19.0, as Wrangler | 22.19.0 and 26 |

Workers deployed to Cloudflare always run on a new enough workerd. The minimum matters for local and self-hosted ones.

The compiler runs directly on Macs with Apple silicon and on x86-64 Linux with AVX2. On Windows and other computers it runs in Docker for now.
`RATTLE_CLOUDFLARE_DOCKER=1` uses Docker anywhere.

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

There are also `.workflow("Order", order)`, `.email(receive)`, `.tail(watch)`, `.websocket(..)` for a Durable Object, and
`.fetch_streamed(handle)`, which gives a request's body in parts.

## Methods for other Workers (RPC)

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
object with `DurableObjects::new("COUNTERS").call("name", "increment", vec![..]).json()?`. [`examples/rpc`](examples/rpc/src/main.rs) has all of it.

Functions and objects with methods of their own (`RpcTarget`) can't be passed either way, and bytes inside a JSON result become lists of numbers.

## Work after the answer (`waitUntil`)

```rust
wait_until(log_visit, path.as_bytes().to_vec());   // anywhere: a request, a method, a cron, a helper
Response::text(202, "accepted").then(send_mail, body)
```

- Nobody waits for this work, and an error in it is logged without changing the answer. The jobs run one after another, whatever fails before.
  After a panic, though, nothing more of the event runs.
- From the call of `wait_until` on, the event goes on even if the client leaves. Without it, Cloudflare cancels a request whose client left,
  between any two calls: put writes that belong together after a `wait_until`, or in it. `.then` starts to count at the response.
- Cloudflare stops the work 30 seconds after the response, or after the client left. Send what is longer, or must not be lost, to a `Queue`.

## Names for the build

Name the class of each Durable Object and Workflow to the build as well, with `--object Counter` and `--workflow Order`. Every event starts from the same clean state, so what an
object has to remember goes in its storage. [`examples/events`](examples/events/src/main.rs) has all of these, and
[`examples/chat`](examples/chat/src/main.rs) has WebSockets, and [`examples/platform`](examples/platform/src/main.rs) has the rest.

## Bindings

| What | How | Tested |
|---|---|---|
| KV, R2, D1, queues, Durable Objects, service bindings, variables, secrets | `Kv`, `R2`, `D1`, `Queue`, `DurableObjects`, `Service`, `variable` | in workerd |
| Workflows | `Workflows` starts and asks; `Steps` does steps, retries, sleeps, waits for events | in workerd |
| Methods of other Workers and of Durable Objects, and serving them (RPC) | `Binding`, `DurableObjects::call`, `Worker::method`, `Worker::object_method` | in workerd, and by hand on Cloudflare |
| Workers AI, AI Gateway | `Ai`: `run`, `run_streamed`, `gateway` | against a stand-in, and by hand on Cloudflare |
| Vectorize, Images | `Binding` | by hand on Cloudflare: upsert, query and get; size and format, and making one smaller |
| Cache, rate limits, static assets | `Cache`, `RateLimit`, `Service` | in workerd; assets against a stand-in |
| Workers for Platforms | `Dispatch` | against a stand-in |
| TCP, WebSockets to and from other servers | `Tcp`, `WebSocket` | in workerd |
| Analytics Engine, version metadata | `Binding` | in workerd |
| Hyperdrive | `Tcp::hyperdrive`: a connection only, as there is no Postgres or MySQL client yet | no |
| mTLS certificates, VPC services | `Service`, as they have only `fetch` | no |
| AI Search, Stream, Browser, email sending, Pipelines, K2, Secrets Store, Flagship, and others | `Binding`, by the names in Cloudflare's documentation | no |

`Binding` calls any method that takes and gives JSON, bytes, streams or responses:

```rust
let matches = Binding::new("INDEX").call("query", vec![vector, options]).json()?;
```

It can't pass a function, so an API that takes a callback needs support of its own, as Workflows have.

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

- **Not yet:** functions and `RpcTarget`s over RPC, Worker Loaders, Containers, HTMLRewriter, Workflow
  rollbacks, `request.cf`, `redirect: "manual"`, `passThroughOnException`, streamed R2 objects, `connect` and streaming tail handlers.
- **Never, as Workers lack them:** threads and raw system sockets.
- **D1 numbers** pass through JavaScript: an integer beyond 2^53 is refused, and a whole `REAL` such as 2.0 comes back as an integer.
- **Memory:** an isolate has 128 MB for all its requests. Each running request's instance has a stack of 1 MiB (`--stack-size`) and a heap.
- **Checked as it runs.** A wrong index or an overflow ends the request with a 500, as code is in Rattle's Rust dialect. The build refuses a
  `.rt` file without `#![dialect(Rust)]`, where they would go unnoticed.
- **Not proved.** The backend is an interim, unproved one (rattle-wasm 0.1.0, by its own authors, Apache-2.0), and `wasm-opt` and
  the host are unproved too. The plan is a proved backend in `disturbing/rattle`.

## License

Apache-2.0.
