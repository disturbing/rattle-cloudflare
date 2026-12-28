export const globalSetup = 'test/pool/delivery/setup.mjs';

export default ({ inject }) => ({
  main: 'examples/platform/build/shim.mjs',
  miniflare: {
    kvNamespaces: ['SEEN'],
    serviceBindings: { PRODUCER: 'producer' },
    workers: [{
      name: 'producer',
      modules: true,
      compatibilityDate: '2026-12-17',
      script: 'export default { fetch: () => new Response("produced") };',
      tails: [inject('consumer')],
      streamingTails: [inject('consumer')],
    }],
  },
});
