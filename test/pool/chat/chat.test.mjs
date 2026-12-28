import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, evictDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { expect, onTestFinished, test, vi } from 'vitest';
import worker from '../../../examples/chat/build/shim.mjs';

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
  socket.binaryType = 'arraybuffer';
  socket.accept();
  onTestFinished(async () => {
    if (socket.readyState === WebSocket.OPEN) socket.close();
    await closed;
  });
  const next = async () => (await messages.read()).value;
  expect(await next()).toBe(`${name} enters ${room}`);
  return { socket, next, closed };
}

test('a hibernated room resumes with the same members, tags and names', async () => {
  const ada = await join('team', 'ada');
  const bob = await join('team', 'bob');
  expect(await ada.next()).toBe('bob enters team');
  const eve = await join('other', 'eve');

  await evictDurableObject(env.ROOMS.getByName('team'));
  bob.socket.send('héllo');
  expect(await ada.next()).toBe('bob: héllo');
  expect(await bob.next()).toBe('bob: héllo');
  eve.socket.send('private');
  expect(await eve.next()).toBe('eve: private');

  const bytes = new Uint8Array([0, 255, 128]);
  bob.socket.send(bytes);
  expect(new Uint8Array(await bob.next())).toEqual(bytes);
  bob.socket.close(4001, 'gone');
  // The sender can already be absent from getWebSockets() during close.
  // Its attachment still identifies Bob to the Rattle leave handler.
  expect(await ada.next()).toBe('bob leaves (4001)');
  ada.socket.send('/leave');
  expect(await ada.closed).toMatchObject({ code: 3000, reason: 'bye' });
});

test('ordinary HTTP cannot enter a WebSocket room', async () => {
  const response = await exports.default.fetch('https://chat.test/rooms/plain/ada');
  expect(response.status).toBe(426);
  expect(await response.text()).toBe('this needs a WebSocket');
});

test('the response can be read while waitUntil keeps the outgoing POST alive', async () => {
  const gate = Promise.withResolvers();
  const log = vi.spyOn(globalThis, 'fetch').mockReturnValue(gate.promise);
  const ctx = createExecutionContext();
  const request = new Request('https://chat.test/later', { method: 'POST', body: 'note' });
  try {
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(202);
    expect(await response.text()).toBe('accepted');
    gate.resolve(new Response('saved'));
    await waitOnExecutionContext(ctx);
    expect(log).toHaveBeenCalledOnce();
    const sent = new Request(...log.mock.calls[0]);
    expect(sent.url).toBe('https://log.example/');
    expect(sent.method).toBe('POST');
    expect(await sent.text()).toBe('note');
  } finally {
    gate.resolve(new Response());
    log.mockRestore();
  }
});
