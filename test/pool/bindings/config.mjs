import { fileURLToPath } from 'node:url';

export default {
  main: 'examples/platform/build/shim.mjs',
  miniflare: {
    assets: { binding: 'ASSETS', directory: fileURLToPath(new URL('./assets/', import.meta.url)) },
    serviceBindings: {
      AI: { name: 'stand-ins', entrypoint: 'Ai' },
      TENANTS: { name: 'stand-ins', entrypoint: 'Tenants' },
    },
    workers: [{
      name: 'stand-ins',
      compatibilityDate: '2026-12-17',
      modules: true,
      scriptPath: fileURLToPath(new URL('./stand-ins.mjs', import.meta.url)),
    }],
  },
};
