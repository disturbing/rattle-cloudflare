import { resolve } from 'node:path';

export const globalSetup = 'test/pool/platform/setup.mjs';
const build = resolve('examples/platform/build');

// Only local bindings. The example's Wrangler config also declares Workers AI.
export default ({ inject }) => ({
  main: 'examples/platform/build/shim.mjs',
  miniflare: {
    // Route the client's outbound upgrade to /socket in the Worker under test.
    // Only the client uses this route, so /tcp still reaches the loopback server.
    serviceBindings: { CLIENT: 'socket-client' },
    workers: [{
      name: 'socket-client',
      compatibilityDate: '2026-12-17',
      modulesRoot: build,
      modules: [
        { type: 'ESModule', path: resolve(build, 'shim.mjs') },
        { type: 'ESModule', path: resolve(build, 'host.mjs') },
        { type: 'CompiledWasm', path: resolve(build, 'app.wasm') },
      ],
      outboundService: inject('socketPeer'),
    }],
    kvNamespaces: ['SEEN'],
    workflows: { ORDERS: { name: 'rattle-orders', className: 'Order' } },
    workerLoaders: { LOADER: {} },
    versionMetadata: 'VERSION',
    analyticsEngineDatasets: { POINTS: { dataset: 'rattle_points' } },
    ratelimits: { LIMIT: { namespace_id: '1001', simple: { limit: 2, period: 60 } } },
  },
});
