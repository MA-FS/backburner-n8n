// Local HTTP servers for the contract tests (a stand-in for n8n or for the Anthropic API).
import type { Server } from 'node:http';

/**
 * Binds the server to a free port on 127.0.0.1 and returns its base URL. A bind failure rejects with the
 * cause, so a hook reports it instead of timing out.
 */
export function listenOnLoopback(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    const failed = (err: Error) =>
      reject(new Error(`could not listen on 127.0.0.1: ${err.message}`, { cause: err }));
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', failed);
      const address = server.address();
      if (address === null || typeof address === 'string') reject(new Error(`unexpected address ${address}`));
      else resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

/** Closes the server, dropping keep-alive connections so the close does not wait for them. */
export const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
