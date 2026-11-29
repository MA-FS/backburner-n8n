// A pass-through SMTP relay in front of Mailpit, for the local stack and CI (SMTP_RELAY_UPSTREAM=mailpit:1025).
// It forwards every byte both ways, and lets a test arm a fault on the server's answer to a message:
//   {vendor: 'smtp', sequence: [{status: 0, after: true}]}            Mailpit accepts, the client never hears
//   {vendor: 'smtp', sequence: [{status: 250, after: true, hold: 'x'}]} the acknowledgement waits for a release
// so the email path can be tested at the exact point SMTP gives no second chance: the relay has queued the
// message (Mailpit has it) and the sender does not know. Faults are global to the relay (SMTP carries no tenant)
// and stored under a pseudo-tenant, like the LLM gateway's. Hosted deployments send straight to Mailpit.
import { createConnection, createServer, type Socket } from 'node:net';
import { getTenant } from './vendors/core.js';
import { type FaultStep, faultDelay, SMTP_FAULT_TENANT, waitAtHold } from './vendors/faults.js';

/** Extensions the relay hides, so the client talks one command at a time over plain text. */
const HIDDEN = /^(PIPELINING|STARTTLS|CHUNKING|SMTPUTF8)\b/i;

function nextFault(): FaultStep | undefined {
  const t = getTenant(SMTP_FAULT_TENANT);
  const fault = t.faults.find((f) => f.vendor === 'smtp');
  if (!fault) return undefined;
  const step = fault.sequence.shift();
  if (fault.sequence.length === 0) t.faults = t.faults.filter((f) => f !== fault);
  return step;
}

/** Rewrites a complete multi-line EHLO reply without the hidden extensions. */
function rewriteEhlo(lines: string[]): string[] {
  const code = lines[0]?.slice(0, 3) ?? '250';
  const kept = lines.filter((l, i) => i === 0 || !HIDDEN.test(l.slice(4)));
  return kept.map((l, i) => `${code}${i === kept.length - 1 ? ' ' : '-'}${l.slice(4)}`);
}

function relay(client: Socket, upstreamHost: string, upstreamPort: number): void {
  const upstream = createConnection({ host: upstreamHost, port: upstreamPort });
  let mode: 'command' | 'data' = 'command';
  let clientLine = '';
  let dataTail = '';
  let lastCommand = '';
  let awaitingDataReply = false;
  let serverBuf = '';
  let reply: string[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close);
  upstream.on('error', close);
  client.on('close', close);
  upstream.on('close', close);

  client.on('data', (chunk: Buffer) => {
    const text = chunk.toString('latin1');
    if (mode === 'data') {
      const seen = dataTail + text;
      if (seen.includes('\r\n.\r\n')) {
        mode = 'command';
        awaitingDataReply = true;
        clientLine = seen.slice(seen.indexOf('\r\n.\r\n') + 5);
      }
      dataTail = seen.slice(-4);
    } else {
      clientLine += text;
      let i = clientLine.indexOf('\r\n');
      while (i >= 0) {
        lastCommand = clientLine.slice(0, i).toUpperCase();
        clientLine = clientLine.slice(i + 2);
        i = clientLine.indexOf('\r\n');
      }
    }
    upstream.write(chunk);
  });

  upstream.on('data', async (chunk: Buffer) => {
    serverBuf += chunk.toString('latin1');
    let i = serverBuf.indexOf('\r\n');
    while (i >= 0) {
      const line = serverBuf.slice(0, i);
      serverBuf = serverBuf.slice(i + 2);
      reply.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const done = reply;
        reply = [];
        if (lastCommand.startsWith('EHLO')) {
          client.write(`${rewriteEhlo(done).join('\r\n')}\r\n`);
        } else if (lastCommand === 'DATA' && line.startsWith('354')) {
          mode = 'data';
          dataTail = '';
          client.write(`${done.join('\r\n')}\r\n`);
        } else if (awaitingDataReply) {
          awaitingDataReply = false;
          const step = nextFault();
          upstream.pause();
          if (step?.hold) await waitAtHold(SMTP_FAULT_TENANT, step.hold);
          if (step?.delay_ms) await faultDelay(step.delay_ms);
          upstream.resume();
          // The relay has the message; the sender is left without its answer.
          if (step && step.status === 0) return close();
          client.write(`${done.join('\r\n')}\r\n`);
        } else {
          client.write(`${done.join('\r\n')}\r\n`);
        }
      }
      i = serverBuf.indexOf('\r\n');
    }
  });
}

/** Starts the relay when SMTP_RELAY_UPSTREAM is set (host:port); listens on SMTP_RELAY_PORT (default 1025). */
export function startSmtpRelay(): void {
  const upstream = process.env.SMTP_RELAY_UPSTREAM;
  if (!upstream) return;
  const [host, port] = upstream.split(':');
  const listen = Number(process.env.SMTP_RELAY_PORT ?? 1025);
  createServer((client) => relay(client, String(host), Number(port ?? 1025))).listen(listen, () =>
    console.log(`[smtp-relay] :${listen} -> ${upstream}`),
  );
}
