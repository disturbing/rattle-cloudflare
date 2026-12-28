import { resolve } from 'node:path';

const build = resolve('examples/rpc/build');
const admin = role => ({ name: 'rattle-rpc', entrypoint: 'Admin', props: { role } });

export default {
  miniflare: {
    serviceBindings: { MATHS: 'rattle-rpc', ADMIN: admin('guest') },
    durableObjects: { COUNTERS: { className: 'Counter', scriptName: 'rattle-rpc', useSQLite: true } },
    // The pool wraps main with a prototype check that hides Rattle's dynamic RPC
    // methods. Run the unmodified shim as a second Worker behind real bindings.
    workers: [{
      name: 'rattle-rpc',
      compatibilityDate: '2026-12-17',
      modulesRoot: build,
      modules: [
        { type: 'ESModule', path: resolve(build, 'shim.mjs') },
        { type: 'ESModule', path: resolve(build, 'host.mjs') },
        { type: 'CompiledWasm', path: resolve(build, 'app.wasm') },
      ],
      serviceBindings: { MATHS: 'rattle-rpc', ADMIN: admin('owner') },
      durableObjects: { COUNTERS: { className: 'Counter', useSQLite: true } },
      outboundService() { throw new Error('Unexpected outbound request in rattle-rpc'); },
    }],
  },
};
