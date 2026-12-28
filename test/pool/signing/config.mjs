import { createPrivateKey, createPublicKey } from 'node:crypto';
import key from './rfc7517.json' with { type: 'json' };

// Public example key from https://www.rfc-editor.org/rfc/rfc7517#appendix-A.2
// Use only for offline tests. No access to .dev.vars or GitHub credentials.
const privateKey = createPrivateKey({ key, format: 'jwk' });
const publicKey = createPublicKey(privateKey);
export default {
  main: 'examples/signing/build/shim.mjs',
  miniflare: {
    bindings: {
      WEBHOOK_SECRET: 'pool-test-secret',
      GITHUB_CLIENT_ID: 'Iv1.pool-test',
      GITHUB_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      TEST_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    },
  },
};
