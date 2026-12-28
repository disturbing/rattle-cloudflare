# Rattle for Cloudflare Workers

[![Tests](https://github.com/disturbing/rattle-cloudflare/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/disturbing/rattle-cloudflare/actions/workflows/test.yml)
[![Node.js 22.19+](https://img.shields.io/badge/Node.js-22.19%2B-39764a)](https://nodejs.org/)
[![Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-395abc)](LICENSE)

Write your handler in [Rattle](https://github.com/disturbing/rattle), a Rust-like language with optional source proofs.
Wrangler runs the Rattle compiler, serves your Worker locally and deploys the WebAssembly bundle.

[Quickstart](#quickstart) · [Examples](#examples) · [API guide](docs/guide.md) · [Roadmap](#roadmap) · [Contribute](CONTRIBUTING.md)

## Quickstart

With **Node.js 22.19+**, create a Worker from the [Wrangler template](template).

```sh
npx github:disturbing/rattle-cloudflare init my-worker
cd my-worker
npm install
npm run dev
```

Open the URL Wrangler prints. You should see **Hello from Rattle!**
Change the greeting in [`src/main.rs`](template/src/main.rs), save and refresh.

The starter includes [`wrangler.jsonc`](template/wrangler.jsonc) with a custom build command.
The first build downloads the compiler. `npm run dev` runs Wrangler and keeps a native Rattle compiler
ready between saves. Edit a file in `src/` and look for **compiled what changed** in the build log.
Docker and direct `npx wrangler dev` sessions use full builds. Deployments always use a fresh optimized build.

<details>
<summary>Can I use <code>wrangler init</code> or Cloudflare’s template CLI?</summary>

In Wrangler 4.177.0, `wrangler init --from-dash` downloads an existing Worker.
For a new Rattle Worker, the quickstart handles project naming, ignore rules and coding agent skills.

If you already use Cloudflare’s older Create Cloudflare CLI, version 2.76.4 can fetch the
[template directory](template) directly. Version 3 retired this workflow.
These commands are for macOS or Linux and create a new project.

```sh
npm create cloudflare@2.76.4 -- my-worker --template disturbing/rattle-cloudflare/template --no-auto-update --no-git --no-deploy --no-agents
cd my-worker
mv gitignore .gitignore
mkdir -p .agents
cp -R .claude/skills .agents/
npm run dev
```

The template already contains `AGENTS.md`. The copy step makes its Rattle skill available to Codex.

</details>

<details>
<summary>System requirements and troubleshooting</summary>

- Apple silicon Macs, ARM64 Linux and x86-64 Linux with AVX2 run the compiler natively. Linux needs `xz`.
- Windows x64 with AVX2 runs the pinned [Windows compiler](https://github.com/disturbing/rattle/releases/tag/toolchain-a0d1f44ef) natively. Keep the bundled `tar.exe` on PATH.
- Intel Macs with AVX2 on macOS 15+ use the [Intel compiler preview](CONTRIBUTING.md#intel-mac-compiler). Use `RATTLE_CLOUDFLARE_DOCKER=1` to opt out.
- On Windows ARM64, older Intel Macs and other hosts, start Docker before running Wrangler.
- Wrangler includes workerd. Self-hosting requires workerd **1.20250521.0** or later. See the [tested versions](CONTRIBUTING.md#toolchain).
- If a build fails, refresh the local URL to see the compiler error and source line.

</details>

### Deploy

Run these commands from `my-worker`. The dry run checks the bundle locally. The last command publishes it.

```sh
npx wrangler deploy --dry-run
npx wrangler login
npx wrangler deploy
```

## Examples

| Build | Start with |
| --- | --- |
| A JSON API | [KV reads and writes](examples/kv-json/src/users.rs) · [R2 and D1](examples/storage/src/main.rs) |
| A GitHub App | [Verify webhooks and sign JWTs](examples/signing/src/main.rs) · [Web Crypto guide](docs/guide.md#sign-and-verify-with-web-crypto) |
| A background job | [Cron and queues](examples/events/src/main.rs) · [Workflows](examples/platform/src/main.rs) |
| A client waiting for work | [Durable Object long polling](docs/guide.md#wait-for-a-durable-object-signal) · [Events example](examples/events/src/main.rs) |
| A chat room | [WebSockets and Durable Objects](examples/chat/src/main.rs) |
| A service for other Workers | [RPC methods](examples/rpc/src/handlers.rs) |
| A parameterized Hyperdrive query | [PostgreSQL](examples/postgres) · Local database test with Docker |
| An HTTP service in a Container | [Containers](examples/containers) · Local binary echo |
| A function with a checked contract | [Rules](examples/rules/src/limits.rt) · [Proof guide](docs/guide.md#prove-it-optional) |
| A page with a small API | [Public demo](examples/demo) · Rate limits and a vote count |

**Early preview.** APIs may change. [Source checks](docs/guide.md#prove-it-optional)
cover the Rattle handlers in all eleven examples using a model of event delivery.
The [proof coverage table](docs/guide.md#what-the-verdict-covers) explains why the WebAssembly output and JavaScript host remain unproved.
See [binding coverage](docs/guide.md#what-is-covered) and [benchmarks](docs/performance.md).

## Roadmap

[![Goal completion by area](https://roadmap.rattled.dev/disturbing/rattle-cloudflare.svg?view=progress)](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=progress)

[🟢 Open goals](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?top=10&hideDone=1) · [📋 Grouped checklist](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?group=1) · [🗓️ Timeline](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=timeline)

The image refreshes every six hours from [GOALS.md](GOALS.md).
Pick a goal and follow the [contributor guide](CONTRIBUTING.md) to run the examples and tests locally.

---

[Apache 2.0](LICENSE) · Built with [disturbing/rattle](https://github.com/disturbing/rattle), a fork of [Anthropic’s Rattle](https://github.com/anthropics/rattle). Independent of Cloudflare and Anthropic.
