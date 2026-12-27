# rattle-cloudflare

[![Test suite](https://github.com/disturbing/rattle-cloudflare/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/disturbing/rattle-cloudflare/actions/workflows/test.yml)
[![Node.js 22.19+](https://img.shields.io/badge/Node.js-22.19%2B-39764a)](https://nodejs.org/)
[![Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-395abc)](LICENSE)

Write a [Cloudflare Worker](https://developers.cloudflare.com/workers/) in
[Rattle](https://github.com/disturbing/rattle), a Rust-like language with optional source proofs.
Write a handler in `.rs`, call Cloudflare bindings directly and deploy WebAssembly with Wrangler.

**Early preview** · APIs may change. Source checks cover a subset of Workers.
The generated WebAssembly and JavaScript host are unproved.
This is an independent project, unaffiliated with Cloudflare or Anthropic.

[Quickstart](#quickstart) · [Examples](#examples) · [API guide](docs/guide.md) · [Benchmarks](docs/performance.md) · [Roadmap](GOALS.md) · [Contribute](CONTRIBUTING.md)

## Quickstart

Install Node.js 22.19 or newer. The compiler runs natively on Apple silicon Macs,
ARM64 Linux and x86-64 Linux with AVX2. Linux also needs `xz`.
On Windows and other hosts, start Docker first.

Wrangler includes the local runtime. If you run workerd yourself, use
**1.20250521.0** or newer for JavaScript Promise Integration.
See the [toolchain table](CONTRIBUTING.md#toolchain) for tested versions.

```sh
npx github:disturbing/rattle-cloudflare init my-worker
cd my-worker
npm install
npm run dev
```

The first build downloads the compiler (about 33 MB on macOS). Open the URL
after `Ready on` to see **Hello from Rattle!**. Edit `src/main.rs` and refresh.

```rust
use worker::{Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match request.path() {
        "/" => Response::text(200, "Hello from Rattle!"),
        _ => Response::text(404, "no such page"),
    }
}
```

Wrangler rebuilds on save. Local KV, D1 and Durable Object data survive a
reload. WebSockets close. If compilation fails, the local response shows
the compiler error and source line.

**Add storage.** Create a namespace with `npx wrangler kv namespace create USERS`
and add the binding in `wrangler.jsonc`. The [KV handler](examples/kv-json/src/users.rs)
shows how to read and write it. Calls look synchronous in Rattle.
Other requests can run while yours waits.

**Deploy from your new project** when you're ready to publish.

```sh
npx wrangler login
npm run deploy
```

Wrangler prints the deployed URL. If you use several Cloudflare accounts,
set `CLOUDFLARE_ACCOUNT_ID`. The generated project also includes
`AGENTS.md` and coding skills for Claude Code and Codex.

## Examples

| Start with | Learn how to |
| --- | --- |
| [KV and JSON](examples/kv-json/src/users.rs) | Handle reads, writes and upstream requests |
| [Storage](examples/storage/src/main.rs) | Store objects in R2 and query D1 |
| [Events](examples/events/src/main.rs) | Handle queues, cron triggers and Durable Object alarms |
| [Chat](examples/chat/src/main.rs) | Manage WebSockets in a Durable Object |
| [Platform](examples/platform/src/main.rs) | Run Workflows and use platform bindings |
| [RPC](examples/rpc/src/main.rs) | Expose methods to other Workers |
| [Rules](examples/rules/src/limits.rt) | Specify and prove properties of a function |

See the [binding support table](docs/guide.md#what-is-covered) for live tests,
workerd coverage and untested APIs. The [proof guide](docs/guide.md#prove-it-optional)
explains what `rattle-cloudflare check` can guarantee.

## Roadmap

[![Goal completion by area](https://roadmap.rattled.dev/disturbing/rattle-cloudflare.svg?view=progress)](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=progress)

[Grouped checklist](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?group=1) · [Timeline](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=timeline) · [Open goals](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?top=10&hideDone=1)

✅ **Shipped** · Native compiler downloads, WebAssembly builds and source checks for simple handlers.

🟢 **Up next** · Request metadata and manual redirects. The [ordered goals](GOALS.md)
include acceptance criteria and follow-up work.

## Contributing

Try the local KV example, run the tests or pick an open goal.
The [contributor guide](CONTRIBUTING.md) covers setup, the code layout and
how to verify changes without a Cloudflare account.

Built with [disturbing/rattle](https://github.com/disturbing/rattle), a fork of
[Anthropic's Rattle](https://github.com/anthropics/rattle). Licensed under [Apache 2.0](LICENSE).
