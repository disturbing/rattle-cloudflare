# Goals

The first open goal has highest priority. Pick one small part and link the goal
ID in your PR. See [Contributing](CONTRIBUTING.md) for local checks.

🟢 Open · 🛠️ Active · ⏸️ Paused · ✅ Done

## G-001: Expose request metadata and manual redirects
- status: open
- scope: worker/src, runtime, examples, test
- why: A login flow needs to inspect a redirect before following it.

- [ ] Read optional `request.cf` fields such as country and city, including when missing locally.
- [ ] Let callers request `redirect: "manual"` and test the 3xx response and location header.

## G-002: Rebuild faster during local development
- status: open
- scope: bin, template, test
- why: Each edit currently triggers a full build.

- [ ] Reuse the compiler across edits and compare incremental output with a clean build.
- [ ] Verify recovery after a compile error and measure edit latency.

## G-003: Verify more bindings on Cloudflare
- status: open
- scope: examples/platform, docs/guide.md
- why: Several bindings only have stand-in tests or documentation.

Use the [coverage table](docs/guide.md#what-is-covered) to choose a binding.
Record the live operation, expected result, cleanup steps and any limits.

## G-004: Reduce CPU time for loops and JSON
- status: open
- scope: bench, worker/src, runtime

Compare the [benchmark suite](bench/README.md) before and after on the same
toolchain. Include JSON, primes, startup time and compressed module size.

## G-005: Extend source proofs to more Workers
- status: open
- scope: check, bin/check.mjs, worker/src, examples/rules

- [ ] Cover handlers registered with `Worker::new()`.
- [ ] Support `Json` and `Binding`.
- [ ] Express a rule about the returned response and reject a planted violation.

## G-006: Build natively on Windows and Intel Macs
- status: open
- scope: bin, toolchain.json, .github/workflows

Verify downloaded archives and run the examples on each host without Docker.

## G-007: Expand streaming and event handling
- status: open
- scope: worker/src, runtime, examples, test

Track `passThroughOnException`, streamed R2 objects, HTMLRewriter, Workflow
rollbacks, `connect` and streaming tail handlers. Add a runnable example and
a workerd test for each feature.

## G-008: Support richer RPC values
- status: open
- scope: worker/src, runtime, examples/rpc, test

Round-trip functions, `RpcTarget` objects and bytes inside JSON results.

## G-009: Integrate more compute and database services
- status: open
- scope: worker/src, examples/platform, docs/guide.md

Cover Worker Loaders, Containers and a Postgres or MySQL client for Hyperdrive.
Threads and raw system sockets remain outside the Workers runtime.

## G-010: Build Workers with Rattle’s WebAssembly backend
- status: done
- scope: bin, toolchain.json

[Shipped in #21](https://github.com/disturbing/rattle-cloudflare/pull/21).
The pinned compiler builds the examples directly for wasm32.

## G-011: Check simple handlers and custom rules
- status: done
- scope: check, examples/rules

[Source checks](docs/guide.md#prove-it-optional) cover simple `serve` handlers
and the rules example. G-005 tracks the remaining proof work.
