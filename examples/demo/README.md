# A public demo

A page that the Worker serves itself, with votes in a Durable Object, a word counter and what Cloudflare says about the
visitor's request. It is made to be left open to anyone on Cloudflare's free plan.

| Request | Answer |
| --- | --- |
| `GET /` | The [page](src/page.html), its [style](src/style.css) at `/style.css` and its [script](src/page.js) at `/page.js` |
| `GET /api/votes`, `POST /api/votes/CHOICE` | The votes. CHOICE is `api`, `app`, `jobs` or `fun` |
| `GET /api/words?text=…` | How many words and characters there are, and the five commonest words |
| `GET /api/visit` | The country, data center and protocol of this request |

## Run it

From the repository, after `npm ci`:

```sh
npm run build:demo
npx wrangler dev --config examples/demo/wrangler.jsonc
node --test test/demo.test.mjs
```

With the [proof setup](../../docs/guide.md#prove-it-optional), `node bin/rattle-cloudflare.mjs check examples/demo/src/main.rs` proves that the source
never panics. That doesn't cover the WebAssembly.

## Deploy it

The first command signs in. The second deploys. The last one takes the demo down again, with its votes.

```sh
npx wrangler login
npm run deploy:demo
npx wrangler delete --config examples/demo/wrangler.jsonc
```

If you have several accounts, set `CLOUDFLARE_ACCOUNT_ID`. The free plan's limits are for a whole account, so visitors can use up what your other
Workers there need. An account of its own avoids that. On a paid plan, requests beyond the included ones cost money.

## What abuse can do

- **Nothing that a visitor writes is stored or shown to others.** A vote is one of four fixed choices. Text goes back only to whoever sent it, as
  JSON, and the page shows it as text. The page's content security policy allows no scripts but its own file.
- **Storage doesn't grow.** One object keeps one value of about 100 bytes. It takes 10,000 votes a day, each of which writes a row.
- **The API takes about 60 requests a minute** from one IPv4 address or IPv6 /64 network. Cloudflare counts approximately, and in each location by
  itself. People who share an address share the limit. Requests to the page itself aren't counted.
- **A flood takes the demo offline until midnight UTC.** The free plan stops at its limits. There are no secrets to find.

| Free plan, for the account | A day | Source |
| --- | --- | --- |
| Requests to Workers | 100,000, then error 1027 | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| CPU time | 10 ms for each request | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |
| Requests to Durable Objects | 100,000 | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Duration of Durable Objects | 13,000 GB-s. One object of 128 MB that is always active uses about 11,000 | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| Rows written | 100,000 | [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |

These were read on 28 December 2026. The [rate limit binding's page](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
names no plan that it needs. The daily limits above and the cap on votes don't depend on it.
