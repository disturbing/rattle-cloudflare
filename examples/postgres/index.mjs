import { Client } from 'pg';
import worker from './build/shim.mjs';

// Create a client per query. Hyperdrive owns the underlying connection pool.
export default {
  fetch(request, env, context) {
    const POSTGRES = {
      async query(sql, parameters) {
        const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
        try {
          await client.connect();
          return (await client.query(sql, parameters)).rows;
        } finally {
          await client.end();
        }
      },
    };
    return worker.fetch(request, { POSTGRES }, context);
  },
};
