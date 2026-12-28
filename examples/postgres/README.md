# PostgreSQL through Hyperdrive

The [Rattle handler](src/main.rs) sends a fixed SQL statement and a separate
parameter list to a small [node-postgres adapter](index.mjs). Only the
adapter receives Cloudflare’s Hyperdrive connection string. The response
contains the rows as JSON. Database errors return a generic 502.

## Try it locally

From the repository root, install the root dependencies once with `npm ci`.
With Docker running, use these commands.

```sh
npm ci --prefix examples/postgres
node bin/rattle-cloudflare.mjs build examples/postgres/src/main.rs --out examples/postgres/build
node --test examples/postgres/postgres.test.mjs
```

The test bundles the Worker, starts PostgreSQL 16 on an ephemeral loopback
port and connects through Miniflare's local Hyperdrive binding. It sends
a name containing an apostrophe and Unicode to `POST /lookup`, checks the
returned row and removes the disposable database. No Cloudflare account
or database credentials are needed.

## Use your own database

Follow [Cloudflare’s node-postgres guide](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/node-postgres/).
Replace the example Hyperdrive ID in `wrangler.jsonc` before deploying.
Keep the connection string out of source control. Bind parameters separately
and keep the SQL under your control. This example does not accept SQL over HTTP.

With the proof toolchain installed, run `node bin/rattle-cloudflare.mjs check examples/postgres/src/main.rs`.
The proof covers the Rattle handler. The driver, database, SQL semantics
and deployed Hyperdrive service require separate integration checks.
