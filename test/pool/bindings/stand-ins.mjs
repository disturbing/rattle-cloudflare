import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

class Gateway extends RpcTarget {
  constructor(id) { super(); this.id = id; }
  getUrl(provider) { return 'https://gateway.example/' + this.id + '/' + provider; }
  run(request) {
    if (request.endpoint !== 'x') throw new Error('Unexpected gateway endpoint');
    return Response.json({ via: this.id, provider: request.provider });
  }
}

export class Ai extends WorkerEntrypoint {
  run(model, input, options) {
    if (input.stream) {
      if (model !== '@cf/test/echo' || input.prompt !== 'go') throw new Error('Unexpected streaming request');
      return new Response('data: one\n\ndata: two\n\n').body;
    }
    return { model, input, options, big: 12345678901234567890n, nothing: undefined };
  }
  gateway(id) { return new Gateway(id); }
  reverse(bytes) { return new Uint8Array(bytes).reverse(); }
}

export class Tenants extends WorkerEntrypoint {
  get(name) { return new Tenant(name); }
}

class Tenant extends RpcTarget {
  constructor(name) { super(); this.name = name; }
  fetch(url, init) {
    const request = new Request(url, init);
    const headers = { 'x-method': request.method, 'x-trace': request.headers.get('x-trace') ?? '' };
    return new Response('tenant ' + this.name + ' got ' + url, { headers });
  }
}

// The Miniflare suite uses this Worker as a trace producer for its tail test.
export default { fetch: (request) => new Response('asset ' + new URL(request.url).pathname) };
