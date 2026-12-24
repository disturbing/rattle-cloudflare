# A Cloudflare Worker in Rattle

- `npm run dev` runs it on this computer, and again after every change in `src`.
- `npm run deploy` puts it on Cloudflare.

The code is in `src/main.rs`. What it can use (KV, D1, Durable Objects, Workflows, AI and more) is in the
[README of rattle-cloudflare](https://github.com/disturbing/rattle-cloudflare). For now, compiling needs Docker on Windows, Macs with Intel
processors and ARM Linux.
