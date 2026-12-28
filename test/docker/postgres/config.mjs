export const globalSetup = './test/docker/postgres/setup.mjs';

export default ({ inject }) => ({
  miniflare: {
    serviceBindings: { LOOKUP: 'postgres' },
    workers: [{ name: 'postgres', ...inject('postgres') }],
  },
});
