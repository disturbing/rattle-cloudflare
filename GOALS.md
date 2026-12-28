# Goals

The first open goal has highest priority. Pick one small part and link the goal
ID in your PR. See [Contributing](CONTRIBUTING.md) for local checks.

🟢 Open · 🛠️ Active · ⏸️ Paused · ✅ Done

The [roadmap](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=progress)
counts finished goals by group. Open goals have a planned stage. Active work
appears under Now. Checkboxes track individual tasks within a goal.

## G-001: Expose request metadata and manual redirects
- status: done
- group: Worker APIs
- scope: worker/src, runtime, examples, test
- why: A login flow needs to inspect a redirect before following it.

- [x] Read optional `request.cf` fields such as country and city, including when missing locally.
- [x] Let callers request `redirect: "manual"` and test the 3xx response and location header.

See [request metadata and redirects](docs/guide.md#request-metadata-and-redirects)
and the [workerd tests](test/request.test.mjs).

## G-002: Rebuild faster during local development
- status: done
- group: Developer tools
- scope: bin, template, test
- why: Reusing the compiler shortens the wait between saving and seeing the new response.

- [x] Reuse the compiler across edits and compare incremental output with a clean build.
- [x] Verify recovery after a compile error and measure edit latency.

[The template test](test/template.test.mjs) verifies recovery and compares the final
Wasm byte for byte with a fresh session. See [local development](CONTRIBUTING.md#incremental-builds).

## G-003: Verify more bindings on Cloudflare
- status: done
- group: Worker APIs
- scope: examples/platform, docs/guide.md
- why: Several bindings only have stand-in tests or documentation.

- [x] Verify [version metadata](docs/guide.md#verify-version-metadata-on-cloudflare) against the active deployment ID.
- [x] Record the live result, cleanup and limits. See the [coverage table](docs/guide.md#what-is-covered) for other bindings.

## G-004: Reduce CPU time for loops and JSON
- status: done
- group: Performance
- scope: bench, worker/src, runtime

Compare the [benchmark suite](bench/README.md) before and after on the same
toolchain. Include JSON, primes, startup time and compressed module size.

- [x] Inline [plain string scanning](bench/README.md#plain-json-strings) and measure it on the standard orders.
- [x] Write [JSON control escapes](bench/README.md#json-control-escapes) without temporary strings.
- [x] Reduce CPU time on the [prime sieve](bench/README.md#prime-sieve) with checked lookups.
- [x] Reduce CPU time on the standard JSON workload with the [opt-in compact heap](bench/README.md#compact-heap).

## G-005: Extend source proofs to more Workers
- status: done
- group: Source proofs
- scope: check, bin/check.mjs, worker/src, examples/rules

- [x] Prove [owned JSON construction and lookups](worker/src/json_value.rs) and reject an unchecked conversion.
- [x] Check [fetch, streamed fetch, scheduled, queue, email and tail handlers](check/serve.rs) registered with `Worker::new()`.
- [x] Check the Rattle entry points in [all nine examples](docs/guide.md#prove-it-optional), including RPC, WebSockets and Workflow rollbacks.
- [x] Check [JSON parsing, writing and binding calls](docs/guide.md#prove-it-optional) and reject an unchecked host result.
- [x] Prove the [handler's response status](examples/rules/src/handler.rt) is 200 or 404 and reject a planted 500.

## G-006: Build natively on Windows and Intel Macs
- status: done
- group: Developer tools
- scope: bin, toolchain.json, .github/workflows

- [x] Build all seven examples with the verified [Windows x64 toolchain](toolchain.json) in CI.
- [x] Verify the [Intel Mac archive](CONTRIBUTING.md#intel-mac-compiler) and run the examples without Docker in [CI](.github/workflows/test.yml).

## G-007: Expand streaming and event handling
- status: done
- group: Worker APIs
- scope: worker/src, runtime, examples, test

Add a runnable example and a workerd test for each feature.

- [x] [`passThroughOnException`](docs/guide.md#origin-fallback) with opt-in and error propagation tested in workerd
- [x] [Streamed R2 downloads](docs/guide.md#stream-an-r2-download)
- [x] [HTMLRewriter](docs/guide.md#rewrite-html-as-it-streams) for element removal and escaped text
- [x] [Workflow rollbacks](docs/guide.md#roll-back-a-workflow-step)
- [x] [Inbound `connect`](docs/guide.md#accept-a-connection) through a TCP service binding
- [x] [Streaming tail handlers](docs/guide.md#receive-streaming-traces)

## G-008: Support richer RPC values
- status: done
- group: Worker APIs
- scope: worker/src, runtime, examples/rpc, test

- [x] Round-trip [nested bytes](docs/guide.md#bytes-inside-rpc-results) from JavaScript through a Rattle method and back.
- [x] Preserve nested bytes when Rattle calls a binding with [`send_with_bytes()`](docs/guide.md#bytes-inside-rpc-results).
- [x] Round-trip [functions and `RpcTarget` objects](docs/guide.md#forward-a-callback-or-an-rpc-target) as top-level arguments.

## G-009: Integrate more compute and database services
- status: done
- group: Worker APIs
- scope: worker/src, examples/platform, docs/guide.md

- [x] [Worker Loaders](docs/guide.md#load-a-child-worker) with an isolated module and binary response
- [x] [Containers](examples/containers) with a named Durable Object and binary echo
- [x] [PostgreSQL through Hyperdrive](examples/postgres) with parameterized queries

Threads and raw system sockets remain outside the Workers runtime.

## G-010: Build Workers with Rattle’s WebAssembly backend
- status: done
- group: Developer tools
- scope: bin, toolchain.json

[Shipped in #21](https://github.com/disturbing/rattle-cloudflare/pull/21).
The pinned compiler builds the examples directly for wasm32.

## G-011: Check simple handlers and custom rules
- status: done
- group: Source proofs
- scope: check, examples/rules

[Source checks](docs/guide.md#prove-it-optional) cover simple `serve` handlers
and the rules example. G-005 extends these checks to event handlers.

## G-012: Sign and verify with Web Crypto
- status: done
- group: Worker APIs
- scope: runtime/host.mjs, worker/src/crypto.rs, worker/src/lib.rs, examples/signing, test, docs/guide.md

- [x] [SHA-256 and HMAC-SHA-256](worker/src/crypto.rs) with Web Crypto verification.
- [x] Sign RS256 with non-extractable PKCS#8 keys and reject PKCS#1 with a format error.
- [x] Keep secrets in the host and return fixed errors without key material.
- [x] [Verify a webhook and sign a GitHub App token](docs/guide.md#sign-and-verify-with-web-crypto). [Test in workerd](test/signing.test.mjs) with GitHub’s vector, modified bytes, missing headers and Node verification.

## G-013: Hold a request in a Durable Object until another one wakes it
- status: done
- group: Worker APIs
- scope: runtime/host.mjs, worker/src/objects.rs, examples, test, docs/guide.md

- [x] [Wait for a named signal or timeout](docs/guide.md#wait-for-a-durable-object-signal) while other requests run.
- [x] [Wake the oldest waiter or everyone](examples/events/src/main.rs) on the same object and topic.
- [x] Remove disconnected requests, abort listeners and timers.
- [x] [Exercise concurrency, timeout and disconnects in workerd](test/signals.test.mjs) using queue state and a real HTTP connection.

## G-014: Prove Worker behavior and test the remaining runtime gaps
- status: done
- group: Source proofs
- scope: examples, worker/src/response.rt, test/pool, runtime/host.mjs, docs

- [x] [Prove application decisions](docs/testing.md) for storage, queues, Workflows, chat, RPC, rules and webhooks.
- [x] Verify the checker rejects a [missing-signature regression](test/check.test.mjs).
- [x] Exercise [Workflow replay and rollback dispatch](test/pool/platform/workflows.test.mjs) and preserve [closed WebSocket data](test/pool/chat/chat.test.mjs) in the JavaScript host.
- [x] Compare [development and optimized Wasm](test/pool/optimizer) and document [upstream verification work](docs/verified-wasm.md).

## G-015: Show when a Cloudflare assumption loses support
- status: done
- group: Source proofs
- scope: assumptions.json, contracts, docs/assumptions.md

- [x] Link [operational claims](assumptions.json) to source contracts and named Cloudflare assumptions.
- [x] Observe D1 batch rollback and Workflow replay in an isolated Worker.
- [x] [Require local observations](docs/assumptions.md) and warn about expired or missing hosted evidence.
- [x] Share optional [hosted observations](.github/workflows/observations.yml) without giving contributors deployment credentials.
