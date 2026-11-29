// One Node process, three roles:
//   sandbox  vendor mocks (/vendors/*) and the LLM gateway (/llm/*): private network only
//   console  the public demo page (/)
//   all      both, for `docker compose up`
//
// A hosted process (PUBLIC_DEMO=true) refuses to start without real secrets (assertHostedConfig). Request
// bodies are capped before any route parses them. Idle connections are kept as listen.ts explains.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { consoleApp, notFound, securityHeaders } from './console/app.js';
import { assertHostedConfig, config } from './lib/config.js';
import { pool } from './lib/db.js';
import { listen } from './lib/listen.js';
import { llmGateway } from './sandbox/llm/gateway.js';
import { startSmtpRelay } from './sandbox/smtp-relay.js';
import { vendorMocks } from './sandbox/vendors/index.js';

assertHostedConfig();

const app = new Hono();
const tooLarge = bodyLimit({
  maxSize: config.sandbox.maxBodyBytes,
  onError: (c) => c.json({ error: 'request body too large' }, 413),
});

if (config.role !== 'sandbox') app.use('*', securityHeaders());

app.get('/healthz', async (c) => {
  await pool.query('SELECT 1');
  return c.json({ ok: true, role: config.role, llm_mode: config.llm.mode });
});

if (config.role !== 'console') {
  app.use('/llm/*', tooLarge);
  app.use('/vendors/*', tooLarge);
  app.route('/llm', llmGateway());
  app.route('/vendors', vendorMocks());
  startSmtpRelay();
}
if (config.role !== 'sandbox') {
  app.route('/', consoleApp());
  app.notFound(notFound);
}

listen(app.fetch, config.port, (info) => {
  console.log(
    `[backburner] role=${config.role} llm=${config.llm.mode}${config.hosted ? ' hosted' : ''} listening on :${info.port}`,
  );
});
