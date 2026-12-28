import { env, exports } from 'cloudflare:workers';
import { evictDurableObject } from 'cloudflare:test';
import { expect, onTestFinished, test } from 'vitest';

async function join(room, name) {
  const response = await exports.default.fetch(`https://chat.test/rooms/${room}/${name}`, {
    headers: { Upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  const messages = new ReadableStream({
    start(controller) {
      socket.addEventListener('message', event => controller.enqueue(event.data));
      socket.addEventListener('close', () => controller.close());
      socket.addEventListener('error', event => controller.error(event.error));
    },
  }).getReader();
  const closed = new Promise(resolve => socket.addEventListener('close', resolve));
  socket.accept();
  onTestFinished(async () => {
    if (socket.readyState === WebSocket.OPEN) socket.close();
    await closed;
  });
  const next = async () => (await messages.read()).value;
  expect(await next()).toBe(`${name} enters ${room}`);
  return { socket, next };
}

test('the close handler can still read the departing socket’s attachment after eviction', async () => {
  const ada = await join('team', 'ada');
  const bob = await join('team', 'bob');
  expect(await ada.next()).toBe('bob enters team');

  await evictDurableObject(env.ROOMS.getByName('team'));
  bob.socket.close(4001, 'gone');
  // The sender can already be absent from getWebSockets() during close.
  // Its attachment still identifies Bob to the Rattle leave handler.
  expect(await ada.next()).toBe('bob leaves (4001)');
});
