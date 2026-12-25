# rattle-cloudflare

Write [Cloudflare Workers](https://developers.cloudflare.com/workers/) in Rattle, a language much like Rust, with no JavaScript of your own. It uses
the compiler of [`disturbing/rattle`](https://github.com/disturbing/rattle), a fork of [Anthropic's Rattle](https://github.com/anthropics/rattle).

Unofficial: not affiliated with or endorsed by Cloudflare or Anthropic.

> **Early preview.** Most of the platform works and is tested, but expect changes that break your code. It is slower than JavaScript and Rust
> at some work ([figures](#performance)), and the WebAssembly that it makes isn't proved. Each edit in `npm run dev` compiles the whole Worker again, in 1 to 3 seconds:
> making that much faster is what we work on next.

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

[Get started](#get-started) · [What is covered](#what-is-covered) · [Backlog](#backlog) · [Performance](#performance) · [Guide](#guide) ·
[How it works](#how-it-works) · [Work on this repository](#work-on-this-repository)

## Get started

You need Node 22.19 or later, and a Mac with Apple silicon or x86-64 Linux with AVX2. On Windows and other computers, Docker has to be
running too.

**1. Make a project and run it.**

```sh
npx github:disturbing/rattle-cloudflare init my-worker
cd my-worker
npm install
npm run dev
```

The first build downloads the compiler (116 MB unpacked on a Mac) and can take half a minute. Open the address after `Ready on`: it says
`Hello from Rattle!`.

**2. Change `src/main.rs`.** Save, and ask again. A change is live in 1 to 3 seconds without a restart, and what is in KV, D1 and Durable Objects
stays. Open WebSockets close. While the code doesn't compile, every answer has the compiler's message:

```text
error: `Request` has no method `pathh` in scope
 --> src/main.rs:8:19
```

**3. Add a binding.** Make a KV namespace with `npx wrangler kv namespace create USERS`, and put it in `wrangler.jsonc`, which has a
commented example of each common binding. Then use it by its name: `Kv::new("USERS").get("ada")?`.

**4. Deploy.**

```sh
npx wrangler login    # once
npm run deploy
```

Wrangler prints the address. A new Worker can take some seconds to answer everywhere. With several Cloudflare accounts, set
`CLOUDFLARE_ACCOUNT_ID`.

| In the project | |
|---|---|
| `src/main.rs` | The Worker |
| `wrangler.jsonc` | Its name, its bindings, and the command that Wrangler runs to compile it |
| `AGENTS.md`, `.claude/skills`, `.agents/skills` | Teach coding agents to write Rattle Workers. Cloudflare's own skills are separate: `npx skills add https://github.com/cloudflare/skills` |
| `build/` | Made by the compiler. Don't edit it |

**Coming from Rust:** traits, generics, closures, iterators, `?`, `format!`, `derive` and `HashMap` work as you know them. There are no crates,
and no `async`: calls block, while other requests go on. Name files `.rs`.

Wrangler and `cf` can't start from another's template, so `init` is a command of this package.

## What is covered

**Live** was tried by hand on Cloudflare, **workerd** is tested on every change in Cloudflare's own runtime, and **stand-in** is tested against an
imitation of the service. **Untested** should work by its documentation, but nobody has tried it.

| Events | How | Tested |
|---|---|---|
| Requests, whole or streamed | `.fetch`, `.fetch_streamed` | workerd, live |
| Cron, queues, email, tail | `.scheduled`, `.queue`, `.email`, `.tail` | workerd; cron and queues: live |
| Durable Objects: requests, alarms, WebSockets | `.object`, `.websocket` | workerd, live |
| Workflows | `.workflow` | workerd, live |
| Methods for other Workers (RPC) | `.method`, `.object_method` | workerd, live |
| Work after the answer (`waitUntil`) | `wait_until`, `Response::then` | workerd, live |

| Bindings and calls | How | Tested |
|---|---|---|
| KV, R2, D1, queues, Durable Objects, service bindings, variables, secrets | `Kv`, `R2`, `D1`, `Queue`, `DurableObjects`, `Service`, `variable` | workerd, live |
| Workflows | `Workflows` starts and asks; `Steps` does steps, retries, sleeps, waits for events | workerd, live |
| Methods of other Workers and of Durable Objects, and serving them (RPC) | `Binding`, `DurableObjects::call`, `Worker::method`, `Worker::object_method` | workerd, live |
| Workers AI, AI Gateway | `Ai`: `run`, `run_streamed`, `gateway` | stand-in, live |
| Vectorize, Images | `Binding` | live: upsert, query and get; size and format, and making one smaller |
| Cache, rate limits, static assets | `Cache`, `RateLimit`, `Service` | workerd; cache and rate limits: live; assets: stand-in |
| Workers for Platforms | `Dispatch` | stand-in |
| TCP, WebSockets to and from other servers | `Tcp`, `WebSocket` | workerd, live |
| Analytics Engine, version metadata | `Binding` | workerd |
| Hyperdrive | `Tcp::hyperdrive`: a connection only, as there is no Postgres or MySQL client yet | untested |
| mTLS certificates, VPC services | `Service`, as they have only `fetch` | untested |
| AI Search, Stream, Browser, email sending, Pipelines, K2, Secrets Store, Flagship, and others | `Binding`, by the names in Cloudflare's documentation | untested |

`Binding` calls any method that takes and gives JSON, bytes, streams or responses:

```rust
let matches = Binding::new("INDEX").call("query", vec![vector, options]).json()?;
```

It can't pass a function, so an API that takes a callback needs support of its own, as Workflows have.

## Backlog

In about this order. None of it is done yet.

| | What | Why |
|---|---|---|
| Next | `request.cf` (a visitor's country, city and more), `redirect: "manual"` | Small, and login flows need the second |
| Next | Faster edits in `npm run dev` | Built: with our own backend an edit is live in about half a second, as only what changed is compiled. It becomes the default with that backend, once a release of the compiler has `rattle build --serve` |
| Next | Trying the untested bindings live | See above |
| Then | Our own WebAssembly backend | The present one is interim. The new one is in `disturbing/rattle` and [can be tried](#work-on-this-repository). It takes 40% less time in `primes`, but 10 times as long in `mandelbrot`: it becomes the default once that is fixed |
| Then | Faster loops and JSON | Where Rattle is furthest behind: see [Performance](#performance). Our own backend helps with both |
| Then | Proofs of more Workers | [`check`](#prove-it-optional) can't take `Worker::new()`, `Json` or `Binding` yet, no rule can speak of a response, and no release of the compiler has the proofs that it needs |
| Later | Windows, Intel Macs and ARM Linux without Docker | |
| Later | `passThroughOnException`, streamed R2 objects, HTMLRewriter, Workflow rollbacks, `connect` and streaming tail handlers | |
| Later | Functions and `RpcTarget`s over RPC, bytes inside JSON results | |
| Later | Worker Loaders, Containers, a Postgres or MySQL client for Hyperdrive | |

**Never, as Workers lack them:** threads and raw system sockets.

## Performance

The same Worker in five languages, on Cloudflare: the CPU time that it recorded for a request, median / 90th percentile, in whole milliseconds. About 100
requests for each cell. Lower is better.

| ms of CPU for a request | hello | kv | json | primes | mandelbrot | Upload, gzipped | Startup |
|---|--:|--:|--:|--:|--:|--:|--:|
| JavaScript | < 1 / < 1 | < 1 / < 1 | < 1 / 1 | 6 / 11 | 3 / 3 | 1 KiB | not stated |
| **Rattle** | < 1 / 1 | 1 / 1 | 1 / 4 | 13 / 22 | 3 / 5 | 75 KiB | 29 ms |
| Rust | < 1 / < 1 | < 1 / 1 | < 1 / 1 | 4 / 6 | 3 / 4 | 82 KiB | 3 ms |
| Go (TinyGo) | 5 / 8 | 5 / 9 | 11 / 19 | 9 / 16 | 8 / 12 | 564 KiB | 17 ms |
| Python | 2 / 6 | 3 / 6 | 4 / 9 | 302 / 529 | 296 / 500 | 32 KiB | 524 ms |

- **Requests that do little** cost about what they do in Rust.
- **JSON** takes more time than in JavaScript and Rust, most of all in the slowest requests.
- **Whole-number loops with many index checks,** as in `primes`, are the weak spot: 2 times JavaScript's time and 3 times Rust's.
- **Floating point** is on a par with both.
- **TinyGo and Python** need more CPU time, except that TinyGo is faster in `primes`.
- **Startup** is longer than in Rust, since a Worker runs once before its first request. That request is then as fast as in Rust.

CPU time is not the time until the answer, where the network counts most. The [backlog](#backlog) has what should make Rattle faster. Finer
figures from one computer, every sample, the code, and how to run it again are in [`bench`](bench/README.md).

## Guide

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
object with `DurableObjects::new("COUNTERS").call("name", "increment", vec![..]).json()?`. [`examples/rpc`](examples/rpc/src/main.rs) has all of it.

Functions and objects with methods of their own (`RpcTarget`) can't be passed either way, and bytes inside a JSON result become lists of numbers.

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
object has to remember goes in its storage. [`examples/events`](examples/events/src/main.rs) has all of these, and
[`examples/chat`](examples/chat/src/main.rs) has WebSockets, and [`examples/platform`](examples/platform/src/main.rs) has the rest.

## Prove it (optional)

> **Not for everyone yet:** this needs a release of `disturbing/rattle` with the recorded proofs of its library, and none is published so far.

```sh
npx rattle-cloudflare check src/main.rs --rattle FOLDER
```

This proves that your Worker's source never panics, whatever the request is and whatever the host answers: no wrong index, no overflow, no
`unwrap` that fails. If something can panic, it names the line. It is separate from the build, which proves nothing and stays fast.

**Rules of your own** go on functions in a `.rt` module that starts with `#![dialect(Rust)]`, as in [`examples/rules`](examples/rules/src/limits.rt):

```rust
pub fn page_size(asked: u32) -> u32
    ensures in_range { 1 ≤ result × result ≤ 100 }
{
    asked.max(1).min(100)
}
```

- **It covers the source,** not the Wasm file, `wasm-opt` or the host. It doesn't cover running out of stack, memory or time either.
- **Each pass lists what it assumes,** such as the simple stand-in that it uses for `serve`.
- **It takes Workers that use `serve`.** It refuses those that use `Worker::new()`, `Json` or `Binding`, since these have no proofs yet.
- **The first check takes about a minute,** and one after an edit 7 to 14 seconds.

## Good to know

- **D1 numbers** pass through JavaScript: an integer beyond 2^53 is refused, and a whole `REAL` such as 2.0 comes back as an integer.
- **Memory:** an isolate has 128 MB for all its requests. Each running request's instance has a stack of 1 MiB (`--stack-size`) and a heap.
- **Checked as it runs.** A wrong index or an overflow ends the request with a 500, as code is in Rattle's Rust dialect. The build refuses a
  `.rt` file without `#![dialect(Rust)]`, where they would go unnoticed.
- **The WebAssembly isn't proved,** also when [`check`](#prove-it-optional) has proved the source. The backend is an interim, unproved one ([rattle-wasm 0.1.0](https://github.com/disturbing/rattle/releases/tag/toolchain-3237c1496-archives), by its own authors, Apache-2.0), and `wasm-opt` and
  the host are unproved too. The plan is a proved backend in `disturbing/rattle`.

## How it works

1. `bin/compile.sh` compiles the `worker` crate and the app to MIR, and the MIR to WebAssembly.
2. `wasm-opt` optimizes the module.
3. `runtime/host.mjs` runs the module's `main` once for each event, in an instance as good as new: a finished one is
   put back exactly as it was before it is used again, and one that panicked never is.
4. The program asks for its event, KV, `fetch` and the rest over descriptor 3, with ordinary `read` and `write` calls. A read suspends the
   program (JSPI) until the promise resolves, so Rattle code blocks and the isolate doesn't.

`toolchain.json` pins the compiler, the library and the WebAssembly backend by SHA-256. All come from releases of
`disturbing/rattle`. Only `bin/compile.sh` knows which backend it is.

## Work on this repository

```sh
npm install
npm test                # builds the examples and tests them in workerd
npm run dev             # rattle-cloudflare dev, with examples/kv-json
npm run deploy:check    # wrangler deploy --dry-run
npm run check:examples  # proves two examples; needs a release with recorded proofs
```

| Needs | Minimum | Tested with |
|---|---|---|
| **workerd** | **1.20250521.0** (21 May 2025), the first with JSPI | 1.20250521.0 and 1.20261217.1 |
| `compatibility_date` | `2025-05-21`, so that an older workerd refuses to start | `2026-12-17` |
| Wrangler | any with that workerd or a later one | 4.177.0 |
| Node, for building | 22.19.0, as Wrangler | 22.19.0 and 26 |

Workers deployed to Cloudflare always run on a new enough workerd. The minimum matters for local and self-hosted ones.

The compiler runs directly on Macs with Apple silicon and on x86-64 Linux with AVX2. On Windows and other computers it runs in Docker for now.
`RATTLE_CLOUDFLARE_DOCKER=1` uses Docker anywhere.

To try our own backend, on a Mac with Apple silicon or on x86-64 Linux, install the
[pre-release of the compiler](https://github.com/disturbing/rattle/releases/tag/toolchain-f4088922c) and name its folder. All tests pass with it on a Mac:

```sh
curl -fsSL https://github.com/disturbing/rattle/releases/download/toolchain-f4088922c/install.sh | sh
export RATTLE_CLOUDFLARE_COMPILER=$(echo ~/.rattle/rattle-f4088922c-*)
```

Any other folder with `bin/rattle` and `library/` works too, if its compiler has `rattle build --target wasm32`.

`rattle-cloudflare build src/main.rs --out build` writes `app.wasm`, `host.mjs` and `shim.mjs`. Point `main` in `wrangler.jsonc` at
`build/shim.mjs`, and `wrangler dev` and `wrangler deploy` work as for any Worker. The template has Wrangler run the build itself, through
`build.command`. In development the module isn't optimized, so it builds faster and is larger and slower.

`rattle-cloudflare dev` is `wrangler dev`, with all its options. If `RATTLE_CLOUDFLARE_COMPILER` names a compiler that has `rattle build --serve`,
that compiler stays until Wrangler ends, and compiles only what changed. Its first build ever compiles the library, which can take a minute. With
any other compiler, or with plain `wrangler dev`, each change compiles the whole Worker.

## License

Apache-2.0.
