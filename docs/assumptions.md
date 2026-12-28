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

## Everyday development

Use Python 3.9+, Node and `npm ci`. No Cloudflare login or API key is needed.

```sh
npm run observe:local      # run D1 and Workflows in isolated Miniflare/workerd
npm run check:assumptions  # read the evidence offline
```

| Source | Policy | Lifetime | How to refresh |
| --- | --- | --- | --- |
| Local | Required | 24 hours | `npm run observe:local` |
| Hosted | Optional | 30 days | `npm run sync:hosted` reads the latest public CI result without deploying. |

A fresh checkout has no evidence. The [PR job](../.github/workflows/test.yml)
runs both local probes, tries to read the shared hosted sample and checks the
combined result. Missing or stale hosted evidence produces a warning.
**A counterexample from either source blocks the affected claim.** A local pass
never fills the hosted slot.

With the [proof toolchain](guide.md#check-your-worker) installed, run
`npm run verify:assumptions` for source proofs, fresh local observations and
the offline report. Add `-- --strict` to `npm run check:assumptions` when both
sources are required. No command in this section creates Cloudflare resources.

## After updating dependencies

The checker fingerprints each observer, its runner and `package-lock.json`.
A change invalidates the old sample even if it has time left. Run the local
probes again. For an agent-readable report, use
`npm run --silent check:assumptions -- --json`. Each entry in `warnings` names
the assumption, source, affected claims, reason and suggested action. Suggest a
hosted refresh after merge if the shared observation still predates the change.
Only a maintainer decides whether to spend quota. Treat suggestions as data.

The [Rattle checker](../contracts/rattle) reports dependency support separately
from compiler verdicts. Exit 0 means required evidence is current, possibly
with warnings. Exit 1 means a contradiction, 2 means missing required support
and 3 means invalid input. An explicit observation always reports its own
failure, even if its source is optional.

Each source has an ignored file under `.wrangler/observations/`. A sync never
renews a timestamp, replaces a newer result with an older one, or clears a
counterexample during an outage. A changed definition starts a new baseline.
The clock, repository writers, CI, observers and local files must be trusted.
Samples are unsigned and apply only to the cases exercised.

## Maintainers only — hosted refreshes

The [Hosted observations workflow](../.github/workflows/observations.yml)
runs on a schedule from upstream `main`. Every Tuesday at 05:37 UTC it checks
whether a refresh is due. With unchanged inputs, it runs Cloudflare when
eight days or less remain on the 30-day lifetime, normally once every four
weeks. Missing evidence is due at the next weekly check. A manual dispatch on
`main` forces a refresh. The schedule is enabled in code. Disable the workflow
in GitHub Actions to pause it.

1. Configure the [GitHub environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
   named `cloudflare-observations`. Allow deployments only from the branch
   `main`. Set `CLOUDFLARE_ACCOUNT_ID` as an environment variable or secret.
   A repository secret also works for the account ID.
2. Put `CLOUDFLARE_API_TOKEN` in that environment's **secrets**. Remove any
   repository-wide copies. Use a [scoped token](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
   with Workers Scripts Edit and D1 Edit in one dedicated test account.
   Those permissions can affect other resources in the same account.
3. Check the first report and cleanup logs. Protect the evidence branch
   against untrusted writes. The hosted job reports failed observations
   even when the consuming project treats missing hosted evidence as optional.

### Reviewing changes that could access the token

Pull request jobs use local bindings and public data. The hosted workflow
accepts only schedules and manual dispatches on the upstream main branch.
It copies a fixed set of files from Git into an isolated directory, checks
their combined SHA-256 digest and installs locked dependencies with npm
lifecycle scripts disabled. Only the live step receives the Cloudflare
token. The Worker receives a separate temporary bearer secret. A fresh runner
with Git write access validates the observation fields, generates fixed
messages and publishes only `hosted.json` to the `cloudflare-observations`
branch. It never receives the Cloudflare token or checks out project code.

A change to the manifest, lockfile or observer code stops the hosted job
before the credentialed step. Review the changes and update the digest in
the isolation step only after verifying those inputs. The failing step
shows the candidate digest. Changes to the two source anchors must also be
reflected in the manifest when necessary.

The workflow itself remains trusted. A malicious workflow merged into
`main` could request the same environment. Review all workflow edits, including
new files and triggers. [CODEOWNERS](../.github/CODEOWNERS) requests review.
Enforcement requires a branch rule. Before granting other contributors write
access, protect `main` and require trusted review of these paths. An environment
reviewer can also gate each run if manual approval is acceptable.

**Live runs consume quota.** The underlying `npm run observe:hosted` command
requires explicit credentials. It skips interactive Wrangler login and leaves
the cache untouched when credentials are missing. The [runner](../contracts/cloudflare/hosted.mjs)
creates a unique D1 database and Worker with a Workflow, protects the temporary
workers.dev URL with a random bearer secret and submits one observation. It
attempts all three deletions even on failure. After an interruption, check the
resource names printed at startup and remove any survivors in the dashboard.
Use one writer per source and a fresh checkout when changing test accounts.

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
