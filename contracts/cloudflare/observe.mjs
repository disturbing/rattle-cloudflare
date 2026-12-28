import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hosted } from './hosted.mjs';

async function local(request) {
  const token = crypto.randomUUID();
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: import.meta.dirname,
    modules: ['worker', 'd1', 'workflow'].map(name => ({
      type: 'ESModule', path: fileURLToPath(new URL('./' + name + '.mjs', import.meta.url)),
    })),
    port: 0, cf: {}, compatibilityDate: '2026-12-17',
    bindings: { TOKEN: token, LOCAL: true },
    d1Databases: ['DB'],
    workflows: { FLOW: { name: 'assumption-workflow', className: 'AssumptionWorkflow' } },
  }));
  try {
    const response = await worker.dispatchFetch('http://observations.test/', {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(request),
    });
    if (!response.ok) throw new Error('Local observer failed with HTTP ' + response.status);
    return await response.json();
  } finally {
    await worker.dispose();
  }
}

const request = JSON.parse(readFileSync(0, 'utf8'));
const source = process.argv[2];
if (!['local', 'hosted'].includes(source) || request.environment !== source) {
  throw new Error('Specify local or hosted and match the requested source.');
}
const result = await (source === 'local' ? local(request) : hosted(request));
console.log(JSON.stringify(result));
