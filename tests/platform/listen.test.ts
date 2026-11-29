// The listener keeps an idle keep-alive connection open longer than the pooled clients that call it (n8n, the
// console, the stack suites) keep theirs, so a client never sends a request on a socket the server is closing.
import { type AddressInfo, connect, type Socket } from 'node:net';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import { listen } from '../../src/lib/listen.js';

const server = listen(new Hono().get('/', (c) => c.text('ok')).fetch, 0);
const port = () => (server.address() as AddressInfo).port;
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Sends one request on `socket` and resolves with the raw response head and body. */
function request(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const onData = (chunk: Buffer) => {
      text += chunk.toString();
      if (text.endsWith('ok')) done(() => resolve(text));
    };
    const onEnd = () => done(() => reject(new Error('the server closed the connection')));
    const done = (settle: () => void) => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      settle();
    };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
  });
}

describe('HTTP listener', () => {
  it('advertises a keep-alive timeout of 65 s', async () => {
    const socket = connect(port(), '127.0.0.1');
    expect(await request(socket)).toMatch(/\r\nKeep-Alive: timeout=65\r\n/i);
    socket.destroy();
  });

  it('still answers on a connection left idle past Node’s 5 s default', async () => {
    const socket = connect(port(), '127.0.0.1');
    await request(socket);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    expect(await request(socket)).toMatch(/^HTTP\/1\.1 200/);
    socket.destroy();
  }, 15_000);
});
