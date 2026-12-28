import { globSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// One project per generated Worker. Use explicit local bindings in test/pool
// so Wrangler doesn't load developers' .dev.vars alongside the test fixtures.
async function workerProject(file) {
  const directory = dirname(file).replaceAll('\\', '/');
  const name = basename(directory);
  const { default: config, globalSetup } = await import(pathToFileURL(file));
  return {
    envDir: false,
    plugins: [
      cloudflareTest(async (context) => {
        const options = typeof config === 'function' ? await config(context) : config;
        return {
          ...options,
          remoteBindings: false,
          miniflare: {
            compatibilityDate: '2026-12-17',
            // The generated shim instantiates the module with its own host imports.
            modulesRules: [{ type: 'CompiledWasm', include: ['**/*.wasm'] }],
            outboundService() {
              throw new Error('Unexpected outbound request in ' + name);
            },
            ...options.miniflare,
          },
        };
      }),
    ],
    test: { name, globalSetup, include: [`${directory}/*.test.mjs`] },
  };
}

export default defineConfig(async ({ mode }) => {
  const directory = mode === 'docker' ? 'test/docker' : 'test/pool';
  const projects = globSync(`${directory}/*/config.mjs`).sort().map(workerProject);
  if (!projects.length) throw new Error(`No Worker projects in ${directory}`);
  return { envDir: false, test: { projects: await Promise.all(projects) } };
});
