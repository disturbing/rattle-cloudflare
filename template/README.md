# Your Rattle Worker

Edit [`src/main.rs`](src/main.rs) to handle requests. Wrangler runs the Rattle compiler
using the build command in [`wrangler.jsonc`](wrangler.jsonc).

## Run locally

Use Node.js 22.19 or later. On Linux, install `xz`. On Windows x64, use an AVX2-capable processor. Windows ARM64 and Intel Macs need Docker.

```sh
npm install
npm run dev
```

Open the printed URL to see **Hello from Rattle!** Save a change and refresh.
The first build downloads the compiler. Wrangler regenerates `build/` on each save.

## Add a binding

Open `wrangler.jsonc` to find commented examples for KV, D1, R2 and other services.
For KV, create a namespace with `npx wrangler kv namespace create USERS`, then
add the returned binding to your config. See the [KV handler](https://github.com/disturbing/rattle-cloudflare/blob/main/examples/kv-json/src/users.rt).

## Deploy

```sh
npx wrangler deploy --dry-run
npx wrangler login
npx wrangler deploy
```

The dry run builds the bundle locally. The final command publishes it to Cloudflare.
If you have multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` first.

Use `npm run dev` for incremental builds on native hosts. Direct `npx wrangler dev` and Docker
rebuild the whole program. To pass Wrangler flags, try `npm run dev -- --port 8788`.

[Examples](https://github.com/disturbing/rattle-cloudflare#examples) · [Worker roadmap](https://roadmap.rattled.dev/disturbing/rattle-cloudflare?view=progress)
