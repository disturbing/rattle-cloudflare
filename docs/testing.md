# Prove behavior first

Name the Cloudflare behavior that a claim depends on. Specify what our Rattle code must
do with the inputs and replies it receives. Keep a runtime test when a bug in **our
code** could still pass those proofs. Check the [existing Node suites](../test)
before adding a second way to exercise the same path.

## What the checker proves

Run `npm run check:examples` with the [proof toolchain](guide.md#check-your-worker).
The verdict lists the checked rules and assumptions. These are examples of properties
that hold across inputs, including ones a test suite is unlikely to enumerate.

| Code | Checked rule |
| --- | --- |
| [Responses](../worker/src/response.rt) | Constructors preserve the supplied status. The byte constructor preserves the exact body. |
| [KV](../examples/kv-json/src/users.rt) and [storage](../examples/storage/src/reply.rt) | Distinguish missing data from errors. A D1 batch or R2 write must succeed before the helper can return 201. The object reply preserves even an empty body. |
| [Workflows](../examples/platform/src/orders.rt) | A failed write requests retry. A successful first attempt returns a retryable busy error. Refusal stops the step. Only a hold can select its original receipt for rollback. |
| [Queues](../examples/events/src/jobs.rt) and [chat](../examples/chat/src/messages.rt) | Retry `later` exactly on attempt one. Distinguish explicit ack and failure. Route binary data to echo, text to broadcast and `/leave` to close code 3000. |
| [RPC](../examples/rpc/src/handlers.rt) | Return the binding’s props, select argument zero for forwarding, preserve values and blobs, and map call results to HTTP statuses. |
| [Signing](../examples/signing/src/webhook.rt) | Missing or wrong-length signature values and negative verification return 401. Verification errors return 500. A 200 requires positive verification. Other App statuses map to 502. |
| [Rules](../examples/rules/src/limits.rt) | Clamp every page size, round discounts correctly and return the least upper bound of the input numbers, including zero for an empty list. |

The [proof job](../.github/workflows/check.yml) checks the entry points and runs
[deliberately broken examples](../test/check.test.mjs) to verify rejection. The
checker fingerprints the source, contracts, proof files and toolchain before reusing
a verdict.

## What a proof leaves open

The model checks each callback independently. It does not run the JavaScript host,
the scheduler or the [packaged Wasm](verified-wasm.md). A service change alone
cannot invalidate a proof about unchanged source and assumptions. If a binding
contract changes, review the affected types, adapters and specifications. CI can
detect a conflict once the changed contract is represented in its inputs.

[External assumptions](assumptions.md) track two of these dependencies with
expiring local and hosted observations. The observers call the bindings directly.
The pool still exercises our own bridge, for example whether a Workflow replay
repeats a Wasm callback or a KV side effect.

The [Workers pool](https://developers.cloudflare.com/workers/testing/vitest-integration/)
covers the following gaps. Remote bindings are disabled.

| Project | What could break in this repository |
| --- | --- |
| [chat](../test/pool/chat) | A close callback loses the sender’s attachment when the socket is missing from the live collection after eviction. |
| [platform](../test/pool/platform) | The host repeats a cached Workflow callback, drops the receipt during late rollback, mishandles an outbound WebSocket upgrade or incorrectly encodes a rate-limit key or result. |
| [optimizer](../test/pool/optimizer) | Development and optimized modules bind different SQL parameters or fail to recover after a rejected promise. A local recorder intercepts the two batches. No database is required. |
| [kv-json](../test/pool/kv-json) and [rules](../test/pool/rules) | Text conversion corrupts binary KV values, overflowing query input wraps, or line splitting loses non-UTF-8 bytes. |
| [signing](../test/pool/signing) | Duplicate headers reach verification or a rejected Web Crypto promise still allows an outgoing request. |
| [services](../test/pool/services) | Our bound-socket adapter corrupts bytes, or a chained stream call loses the response. A loopback peer and a direct binding call provide the comparison. |

## Run locally

From the repository root with Node 22.19 or newer, run these commands. The first
build downloads the pinned compiler. No Cloudflare account is required.

```sh
npm ci
npm test                 # build the examples and run Node and workerd checks
npm run build:pool       # add the services fixture and development Wasm
npm run test:pool        # exercise the remaining gaps
```

For an isolated edit, rebuild the relevant example and select a project.

```sh
npm run build:platform
npm run test:pool -- --project platform
```

After changes to the compiler or host, rebuild both groups. Some tests deliberately
reject a promise or force a Workflow timeout. Workerd logs these exceptions even
when the test passes. Use Vitest’s result and exit status.

The [pool configuration](../vitest.config.mjs) discovers `test/pool/*/config.mjs`.
Keep fixtures local, give each case its own state and wait for observable events.
When a proof covers the last gap in a test, remove the test.
