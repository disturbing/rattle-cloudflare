export default {
  main: 'examples/chat/build/shim.mjs',
  miniflare: {
    durableObjects: { ROOMS: { className: 'Room', useSQLite: true } },
  },
};
