import { once } from 'node:events';
import { createServer } from 'node:net';

// Echo a four-byte frame even if it arrives across several TCP reads.
export default async function setup(project) {
  const server = createServer((socket) => {
    socket.on('readable', () => {
      const frame = socket.read(4);
      if (frame) socket.end(frame);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  project.provide('databasePort', server.address().port);
  return () => server[Symbol.asyncDispose]();
}
