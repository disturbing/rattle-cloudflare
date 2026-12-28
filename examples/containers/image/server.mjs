import { createServer } from 'node:http';

createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/echo') {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/octet-stream', 'x-source': 'container' });
  request.pipe(response);
}).listen(8080, '0.0.0.0');
