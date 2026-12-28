export const globalSetup = 'test/pool/services/setup.mjs';

export default ({ inject }) => ({
  main: 'test/build/services/shim.mjs',
  miniflare: {
    hyperdrives: { DB: `postgresql://test:test@127.0.0.1:${inject('databasePort')}/test` },
    images: { binding: 'IMAGES' },
  },
});
