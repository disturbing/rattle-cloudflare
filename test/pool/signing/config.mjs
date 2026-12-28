export default {
  main: 'examples/signing/build/shim.mjs',
  miniflare: { bindings: { WEBHOOK_SECRET: 'pool-test-secret' } },
};
