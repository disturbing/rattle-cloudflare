export default {
  main: 'examples/events/build/shim.mjs',
  miniflare: {
    durableObjects: { COUNTERS: { className: 'Counter', useSQLite: true } },
    kvNamespaces: ['SEEN'],
    serviceBindings: { OTHER: 'rattle-kv-json' },
    queueProducers: { JOBS: { queueName: 'rattle-jobs' } },
    queueConsumers: { 'rattle-jobs': { maxBatchSize: 1, maxBatchTimeout: 0 } },
    // Stand in for the external service with a second, local Worker.
    workers: [{
      name: 'rattle-kv-json',
      modules: true,
      script: `export default {
        async fetch(request) {
          return Response.json({ method: request.method, body: await request.text() });
        }
      }`,
    }],
  },
};
