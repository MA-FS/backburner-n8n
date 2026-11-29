// The process's HTTP listener.
//
// Node closes an idle keep-alive connection after 5 s. The pooled clients that call this process (n8n's HTTP
// Request nodes, the console's calls to the sandbox, the stack suites) can keep a socket idle for longer, and a
// client whose event loop is busy can send its next request on a socket the server has just closed ("other
// side closed"). The server therefore keeps idle connections for 65 s, longer than those clients' pools, and
// says so in its Keep-Alive header, so a client that reads it closes first. The headers timeout must exceed it.
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';

export const KEEP_ALIVE_TIMEOUT_MS = 65_000;

export function listen(
  fetch: (req: Request) => Response | Promise<Response>,
  port: number,
  onListening?: (info: AddressInfo) => void,
) {
  return serve(
    {
      fetch,
      port,
      serverOptions: {
        keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
        headersTimeout: KEEP_ALIVE_TIMEOUT_MS + 1_000,
      },
    },
    onListening,
  );
}
