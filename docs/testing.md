# Test a Rattle Worker

Use [Cloudflare’s Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/)
to run a compiled Worker inside workerd. The tests send requests through the generated
shim and Wasm, then inspect replies, bindings and side effects. They need no Cloudflare
account. The first build downloads the pinned compiler.

## Run the pool

From the repository root with Node 22.19 or newer, run these commands.

```sh
npm ci
npm run build:examples
npm run build:pool
npm run test:pool
```

During development, rebuild just the Worker you changed. For example, try a Workflow
change or a D1 query.

```sh
npm run build:platform
npm run test:pool -- --project platform
npm run build:storage
npm run test:pool -- --project storage
```

Rebuild both groups after changing shared Rattle code or the host. The `optimizer`
project needs both storage builds. A test-only services Worker also lives in
`test/build`. Failure cases deliberately trigger workerd exceptions, including
rejected RPCs and timed-out steps. Check Vitest’s final result and exit status.

## What runs locally

| Project | What the test observes |
| --- | --- |
| [platform](../test/pool/platform/workflows.test.mjs) | HTTP starts an order. The first reservation fails, the second succeeds, and the Workflow waits for payment. Restarting at payment preserves the reservation. Refusal and forced timeouts exercise rollback and retry limits. |
| [storage](../test/pool/storage), [kv-json](../test/pool/kv-json) | A failed D1 batch leaves zero rows. A retry commits two. KV and R2 tests follow cursors, check binary content, ranges and deletion. |
| [events](../test/pool/events), [chat](../test/pool/chat) | Queue retry reaches KV, SQLite survives eviction, an alarm fires, an aborted poll releases its waiter, and a WebSocket close still identifies the sender after hibernation. |
| [delivery](../test/pool/delivery), [platform I/O](../test/pool/platform/platform.test.mjs) | Local producer traces, simulated email, streaming, Cache, Worker Loaders, TCP half-close, WebSocket upgrades and version metadata. |
| [rpc](../test/pool/rpc), [rules](../test/pool/rules), [signing](../test/pool/signing) | Default and named entrypoints, object methods, HTTP parsing, binary webhook verification and a verifiable JWT. GitHub requests are intercepted. |
| [services](../test/pool/services), [bindings](../test/pool/bindings) | Local Images transforms, Secrets Store rotation, raw Hyperdrive TCP, static files and [service simulations](guide.md#what-is-covered). |
| [optimizer](../test/pool/optimizer) | Optimized and development builds handle the same failed batch, recovery and Unicode readback against independent D1 databases. The test checks expected rows and compares HTTP results. |

### Docker

With a local Docker daemon, run the two additional projects. These use disposable
local resources. Cloudflare’s container runtime may pull its proxy image and request
Docker privileges. Only run trusted images and test code on that daemon.

```sh
npm ci --prefix examples/postgres
npm ci --prefix examples/containers
npm run build:docker
npm run test:docker
```

[PostgreSQL](../test/docker/postgres) uses a Wrangler bundle so `pg` selects its Workers
socket implementation. A local Hyperdrive binding connects directly to PostgreSQL 16
on a private loopback port. [Containers](../test/docker/containers) sends ten distinct
concurrent binary requests through a named Durable Object to the example image.

### Add a test

1. Pick a project in [test/pool](../test/pool) or add a folder with `config.mjs` and
   a `*.test.mjs` file. The [root configuration](../vitest.config.mjs) discovers it.
2. Use `exports.default.fetch` from `cloudflare:workers` for requests and `env` to
   inspect stored state independently. See [Cloudflare’s test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/).
3. Use a separate key, object or instance for each test. Files are isolated, tests
   within a file can share storage. Wait for an event, inspect state or poll with a
   deadline. Repeat in parallel and shuffle with a recorded seed before review.

The [CI workflow](../.github/workflows/test.yml) runs the pool on Linux with Node
22.19 and 26, plus a separate Linux Docker job. Keep running `npm test` for the
CLI, old workerd, panic isolation, real HTTP disconnects and other host checks.

## What a proof leaves open

A [source verdict](guide.md#what-the-verdict-covers) covers arbitrary inputs under
the printed assumptions. A test follows specific inputs through more layers.
Both can catch a bug the other misses.

| Source guarantee or assumption | Extra runtime check | What still needs evidence |
| --- | --- | --- |
| A parsed missing signature returns 401. A 200 requires positive verification. | Invalid headers and changed bytes produce no App request. A successful delivery signs a JWT that verifies with the test public key. | Prove the parser and the absence of effects on rejection. Web Crypto and real GitHub authorization remain external. |
| Each registered callback is checked separately. | A real local Workflow restarts at payment without another reservation write. A close handler reads an attachment after eviction. | Specify ordering, replay and cancellation invariants across callbacks. Test live failover separately. |
| The code safely handles arbitrary host replies. | A D1 constraint failure rolls back a batch, observed through an independent query. | State the database guarantees the application relies on. Local D1 cannot demonstrate cross-region behavior. |
| The checker reads source with the proof toolchain’s library. | Two Wasm builds agree on a stateful example in workerd. | [Connect the emitted bytes and host to the proof](verified-wasm.md). A finite comparison cannot establish compiler correctness. |

Remote bindings are disabled. [Cloudflare’s binding matrix](https://developers.cloudflare.com/workers/local-development/bindings-per-env/)
explains local differences. AI, AI Gateway, AI Search, Vectorize, Dispatch, VPC,
mTLS, K2 and Browser Run have explicit stand-ins. Email is captured locally,
Stream skips transcoding, Pipelines discards records and Flagship exercises a missing
flag. Real routing, certificates, delivery, managed storage, quotas and regional
consistency require separate checks against disposable deployed resources.
