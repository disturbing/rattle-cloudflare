# Forward a request to a Container

The [Rattle Worker](src/main.rs) sends just the request body to one named
Durable Object. Cloudflare’s [Container class](index.mjs) starts a small
[HTTP server](image/server.mjs) on demand. Outbound internet is disabled.
The server echoes binary data and adds an `x-source: container` header.

## Try it locally

Install the root dependencies with `npm ci`, then run these commands from
the repository root with Docker running.

```sh
npm ci --prefix examples/containers
node bin/rattle-cloudflare.mjs build examples/containers/src/main.rs --out examples/containers/build
npx wrangler dev --config examples/containers/wrangler.jsonc --local --port 0 --inspector-port 0
```

Wrangler builds the Docker image and prints a local URL. In another terminal
replace `LOCAL_URL` below with that URL.

```sh
node examples/containers/smoke.mjs LOCAL_URL
```

The check compares ten concurrent responses with different binary inputs.
Stop Wrangler with Ctrl+C. The local run does not provision a hosted Container.

## Proof and deployment

With a proof toolchain, run `node bin/rattle-cloudflare.mjs check examples/containers/src/main.rs`.
This checks the Rattle request handler and Durable Object client. The image,
JavaScript, resource limits and Cloudflare service are outside that proof.

Review [Cloudflare Containers setup and costs](https://developers.cloudflare.com/containers/get-started/)
before deploying. The example limits the deployment to one instance with
a one-minute idle timeout. Add authentication and request limits before
exposing it to other users.
