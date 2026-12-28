export default {
  main: 'examples/kv-json/build/shim.mjs',
  miniflare: {
    kvNamespaces: ['USERS'],
    // Keep both hops local while exercising workerd's redirect handling.
    outboundService(request) {
      const next = 'https://upstream.example/welcome';
      if (request.url === 'https://upstream.example/hello') {
        return new Response('redirecting', { status: 302, headers: { location: next } });
      }
      if (request.url === next) return new Response('welcome', { headers: { 'x-upstream': 'yes' } });
      throw new Error(`Unexpected outbound request to ${request.url}`);
    },
  },
};
