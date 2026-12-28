import { once } from 'node:events';
import { createServer } from 'node:net';

// Hyperdrive connects directly to a local TCP peer. Recognize just the
// PostgreSQL SSLRequest packet and decline TLS like a plaintext server.
export default async function setup(project) {
  const server = createServer((socket) => {
    let packet = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      packet = Buffer.concat([packet, chunk]);
      if (packet.length >= 8) socket.end(packet.equals(Buffer.from('0000000804d2162f', 'hex')) ? 'N' : '?');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  project.provide('databasePort', server.address().port);
  return () => server[Symbol.asyncDispose]();
}
