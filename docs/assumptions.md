# Does Cloudflare still behave as expected?

The [source proofs](testing.md) cover decisions our code makes. A second check
asks whether a dependency still behaves as those decisions expect. Each
**assumption** names one external behavior. Its **observer** is a small
integration test that calls the service directly and records the outcome.

For example, [`created`](../examples/storage/src/reply.rt) can only acknowledge a
successful write. If D1 ever rejected a batch **after** persisting its first
insert, that proof would still hold. The observer would find a leftover row,
and the report would flag `storage.both_notes`. The order claim is independent.

| Operational claim | External observation | Related source rule |
| --- | --- | --- |
| `storage.both_notes` | [D1](../contracts/cloudflare/d1.mjs) commits two valid inserts and leaves neither invalid-batch insert after a NOT NULL failure. [Batch semantics](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) | [created](../examples/storage/src/reply.rt) connects a successful result to HTTP 201. |
| `orders.resume_payment` | [Workflows](../contracts/cloudflare/workflow.mjs) reuses a generated reservation receipt when [restarted at payment](https://developers.cloudflare.com/workflows/build/workers-api/#restart) and accepts a different payment. [Events can arrive before the wait](https://developers.cloudflare.com/workflows/build/events-and-parameters/). | [reserved](../examples/platform/src/orders.rt) covers successful later reservation attempts. |

These links are maintained by hand in [assumptions.json](../assumptions.json).
Each anchor must occur exactly once. The operational claims go beyond the source
rules. Seeing the same receipt does not prove exactly-once execution. The
[Workers pool](testing.md) exercises our JS and Wasm bridge separately.

## Bootstrap the evidence

Use Python 3.9+, Node and `npm ci`. A fresh checkout starts unconfirmed.
The two sources run the same [probe Worker](../contracts/cloudflare/worker.mjs).
Each writes a separate, ignored file under `.wrangler/observations/`.

| Command | What it does | Default lifetime |
| --- | --- | --- |
| `npm run observe:local` | Run Miniflare and workerd with fresh local D1 and Workflow bindings, as used for local development. CI runs this once on Linux. | 24 hours |
| `npm run observe:hosted` | Run once in the selected Cloudflare account. Requires explicit setup below. | 48 hours |
| `npm run check:assumptions` | Read both files offline and require current support from both sources. Add `-- --json` for per-source timestamps. | No refresh |
| `npm run verify:assumptions` | Run [source checks](guide.md#check-your-worker) first, then check both evidence files. | No refresh |

A local pass cannot establish hosted behavior. To bootstrap hosted evidence,
review the [runner](../contracts/cloudflare/hosted.mjs), authenticate Wrangler
and choose a test account. **This consumes Cloudflare quota.** Run only on
trusted code. Never give an untrusted pull request deployment credentials.

```sh
npx wrangler whoami
CLOUDFLARE_ACCOUNT_ID=your-account-id npm run observe:hosted
npm run check:assumptions
```

The runner creates a unique D1 database and a Worker with a Workflow. It
protects the temporary workers.dev URL with a random bearer secret, waits
for readiness, submits one observation and attempts all three deletions in
a finally block. No recurring job is installed. If interrupted, check the
resource names printed at startup and remove any survivors in the dashboard.
Use one writer per source. When switching Cloudflare accounts, use a fresh
checkout so previous evidence cannot stand in for the new account.

## Read the result

- **Observed** means all requested sources passed the sampled cases.
- **Contradicted** means a source exposed a counterexample. Review dependent
  claims even when other sources pass. An unavailable run cannot clear it.
- **Unconfirmed** means evidence is absent, expired, unavailable, from another
  environment or for an older definition. Run the affected observer again.
  A new pass can clear a counterexample.

The [Rattle assumptions tool](../contracts/rattle) reports dependency support
separately from the compiler. Exit codes are 0 for current observations, 1 for
a contradiction, 2 for unconfirmed and 3 for invalid input. Protect the
evidence files, clock and runner as trusted inputs. These samples have no
independent signature or guarantee about other regions, times or inputs.

## Add an observer

1. Define the external behavior and its affected claims in the manifest.
   Give each source a positive `ttl_seconds`. Set `max_age_seconds` on an
   assumption to cap it further. A pass expires exactly at its deadline.
2. Add a probe with isolated state and cleanup. Return `passed`,
   `contradicted` or `unavailable` with a diagnostic that contains no secrets.
   Reserve contradictions for observed behavior, including a failed negative
   control. A network failure leaves the result unconfirmed.
3. Register the probe in the Worker and include the probe, runner and dependency
   pins in the assumption's `observer` file list. A changed fingerprint needs
   fresh observations. Recheck after dependency upgrades and before relying
   on a claim. The checker only evaluates freshness when invoked.
