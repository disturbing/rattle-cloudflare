import { probeD1 } from './d1.mjs';
import { probeWorkflow } from './workflow.mjs';
export { AssumptionWorkflow } from './workflow.mjs';

const probes = {
  'cloudflare.d1.atomic_batch': probeD1,
  'cloudflare.workflows.step_replay': probeWorkflow,
};

export default {
  async fetch(request, env) {
    if (!env.TOKEN || request.headers.get('Authorization') !== 'Bearer ' + env.TOKEN) {
      return new Response(null, { status: 403 });
    }
    if (request.method === 'GET') return new Response(null, { status: 204 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { nonce, assumptions, environment } = await request.json();
    if (environment !== (env.LOCAL ? 'local' : 'hosted') ||
        JSON.stringify(assumptions) !== JSON.stringify(Object.keys(probes).sort())) {
      return new Response(null, { status: 400 });
    }
    const results = {};
    for (const key of assumptions) results[key] = await probes[key](env);
    return Response.json({ nonce, environment, results });
  },
};
