export const globalSetup = 'test/pool/services/setup.mjs';

// These stand-ins run in a separate Worker. No private network, certificate,
// search index, vector index, K2 stream or Chrome installation is required.
const standIns = `
  import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
  export class Origin extends WorkerEntrypoint {
    async fetch(request) {
      return Response.json({
        via: this.ctx.props.via, method: request.method, url: request.url,
        trace: request.headers.get('x-trace'), body: await request.text(),
      }, { status: 202 });
    }
  }
  class Index extends RpcTarget {
    search({ query }) {
      return { search_query: query, chunks: [{ id: '1', type: 'text', score: 0.9, text: 'Hello', item: { key: 'README.md' } }] };
    }
  }
  export class Search extends WorkerEntrypoint {
    get(name) {
      if (name !== 'docs') throw new Error('Unknown index');
      return new Index();
    }
  }
  export class VectorIndex extends WorkerEntrypoint {
    query(vector, options) {
      if (vector[0] !== -0.25 || vector[1] !== 0.5 || options.topK !== 1 || options.returnMetadata !== 'all') {
        throw new Error('Unexpected Vectorize query');
      }
      return { count: 1, matches: [{ id: 'doc', score: 0.875, metadata: { title: 'Guide' } }] };
    }
  }
  export class Records extends WorkerEntrypoint {
    send(records) {
      const bytes = records[0].content;
      return { success: records.length === 1 && bytes instanceof Uint8Array && bytes.join() === '0,255,128' };
    }
  }
  export class Browser extends WorkerEntrypoint {
    quickAction(action, { html }) {
      if (action !== 'screenshot' || html !== '<p>Rattle</p>') throw new Error('Unexpected browser arguments');
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    }
  }
  export default { fetch: () => new Response(null, { status: 404 }) };
`;

export default ({ inject }) => ({
  main: 'test/build/services/shim.mjs',
  miniflare: {
    hyperdrives: { DB: `postgresql://test:test@127.0.0.1:${inject('databasePort')}/test` },
    secretsStoreSecrets: { TOKEN: { store_id: 'local', secret_name: 'token' } },
    flagship: { FLAGS: { app_id: 'local' } },
    email: { send_email: [{ name: 'MAIL', destination_address: 'recipient@example.com' }] },
    stream: { binding: 'VIDEOS' },
    images: { binding: 'IMAGES' },
    pipelines: ['PIPE'],
    serviceBindings: {
      CERT: { name: 'stand-ins', entrypoint: 'Origin', props: { via: 'certificate' } },
      PRIVATE: { name: 'stand-ins', entrypoint: 'Origin', props: { via: 'private' } },
      SEARCH: { name: 'stand-ins', entrypoint: 'Search' },
      INDEX: { name: 'stand-ins', entrypoint: 'VectorIndex' },
      RECORDS: { name: 'stand-ins', entrypoint: 'Records' },
      BROWSER: { name: 'stand-ins', entrypoint: 'Browser' },
    },
    workers: [{ name: 'stand-ins', modules: true, script: standIns, compatibilityDate: '2026-12-17' }],
  },
});
