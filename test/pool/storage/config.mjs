export default {
  main: 'examples/storage/build/shim.mjs',
  miniflare: {
    bindings: { GREETING: 'héllo', EMPTY: '', LIMITS: { most: 3 } },
    kvNamespaces: ['USERS'],
    r2Buckets: ['FILES'],
    d1Databases: ['DB'],
  },
};
