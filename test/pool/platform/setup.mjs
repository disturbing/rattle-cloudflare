import { once } from 'node:events';
import { createServer } from 'node:net';
import { getRunnerName } from '@cloudflare/vitest-plugin';

export default async function setup(project) {
  project.provide('socketPeer', getRunnerName(project));
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { received += chunk; });
    // Reply only when the Worker has closed its write side.
    socket.on('end', () => socket.end(`heard ${received}`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  project.provide('tcpPort', server.address().port);
  return () => server[Symbol.asyncDispose]();
}
