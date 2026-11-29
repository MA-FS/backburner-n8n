// Console settings, read once from the environment. Everything has a safe local default; the hosted demo
// sets PUBLIC_DEMO=true, and then the process refuses to start unless the hosted requirements hold
// (hostedProblems below plus assertHostedConfig in lib/config.ts).
import { randomBytes } from 'node:crypto';
import { config, flag, hostedConfigProblems } from '../lib/config.js';

const num = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number (got "${raw}")`);
  return n;
};
const bool = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name] ?? '';
  return raw.trim() ? flag(raw) : fallback;
};

const publicDemo = config.hosted;
const sessionSecret = process.env.SESSION_SECRET ?? '';

/** Free chat sends visitor text to a live model, so it is only on when the gateway can call one. */
const liveCapable = config.llm.mode === 'hybrid' || config.llm.mode === 'live';

export const settings = {
  /** Hosted mode: hides editor links, enforces the caps below, secure cookies, HSTS. */
  publicDemo,
  /** Signs the session cookie. A random per-process secret is fine locally (sessions reset on restart). */
  sessionSecret: sessionSecret || randomBytes(32).toString('hex'),
  /** The session cookie's Secure flag. Hosted, it must be on (the demo is HTTPS only). */
  cookieSecure: bool('SESSION_COOKIE_SECURE', publicDemo),
  /**
   * Header the edge proxy sets to the client's address (rate limiting only). Hosted on Fly this is
   * Fly-Client-IP, which the proxy overwrites. Empty: use the socket peer (local runs).
   */
  clientIpHeader: (process.env.CLIENT_IP_HEADER ?? (publicDemo ? 'fly-client-ip' : '')).trim().toLowerCase(),
  /** n8n as the console reaches it (private network). Only fixed webhook paths are ever called. */
  n8nUrl: config.n8nUrl.replace(/\/$/, ''),
  /** n8n editor as a developer's browser reaches it. Only linked when not a public demo. */
  n8nEditorUrl: config.n8nPublicUrl.replace(/\/$/, ''),
  /** The sandbox (vendor mocks admin: seed, clock, fault, expect). Same process when ROLE=all. */
  sandboxUrl: (process.env.SANDBOX_URL ?? `http://127.0.0.1:${config.port}`).replace(/\/$/, ''),
  mailpitUrl: config.mailpitUrl.replace(/\/$/, ''),
  opsToken: config.opsToken,
  repoUrl: (process.env.REPO_URL ?? 'https://github.com/MA-FS/backburner-n8n').replace(/\/$/, ''),
  workflowsDir: process.env.WORKFLOWS_DIR ?? `${process.cwd()}/workflows`,
  /** Run every scenario once, unseen, whenever n8n comes up, so the first visitor meets a warm n8n. */
  warmUpN8n: bool('N8N_WARMUP', publicDemo),
  /** Largest request body the console accepts (it only ever takes a short form post). */
  maxBodyBytes: num('CONSOLE_MAX_BODY_BYTES', 8 * 1024),

  session: {
    /** Hard lifetime of a visitor session. */
    ttlMinutes: num('SESSION_TTL_MINUTES', 120),
    /** A session with no requests for this long is swept. */
    idleMinutes: num('SESSION_IDLE_MINUTES', 30),
    /** Concurrent visitor sessions. New visitors past the cap see a "busy" page. */
    maxConcurrent: num('MAX_CONCURRENT_SESSIONS', publicDemo ? 25 : 200),
    /** New sessions one client address may open per window (0 = unlimited). */
    createPerClient: num('SESSIONS_PER_CLIENT', publicDemo ? 8 : 0),
    createWindowMinutes: num('SESSIONS_PER_CLIENT_WINDOW_MINUTES', 10),
    /** Scenario runs one session may start per window (0 = unlimited). */
    scenarioStarts: num('SCENARIO_STARTS_PER_WINDOW', publicDemo ? 12 : 0),
    scenarioWindowMinutes: num('SCENARIO_STARTS_WINDOW_MINUTES', 10),
  },

  streams: {
    /** Open live feeds per session; a new one closes the oldest beyond this. */
    perSession: num('SSE_STREAMS_PER_SESSION', 3),
    /** Open live feeds in the whole process; past this a new one is refused (the page still works). */
    total: num('SSE_STREAMS_TOTAL', publicDemo ? 150 : 1000),
    /** A feed is closed after this long; the browser reconnects and resumes from its last event id. */
    maxSeconds: num('SSE_MAX_SECONDS', 600),
  },

  freeChat: {
    enabled: bool('FREE_CHAT', liveCapable),
    /** Messages a visitor may send to the live agent per session. */
    messagesPerSession: num('FREE_CHAT_MESSAGES_PER_SESSION', 8),
    /**
     * Free-chat numbers the sessions of one client address may hold at once (0 = unlimited). A visitor
     * without cookies opens a new session per request; this keeps one network from emptying the pool.
     */
    numbersPerClient: num('FREE_CHAT_NUMBERS_PER_CLIENT', 2),
    /** Longest message accepted from the phone (two GSM-7 segments). */
    maxChars: num('FREE_CHAT_MAX_CHARS', 306),
    /** How long to wait for Sam's reply before falling back. */
    replyTimeoutMs: num('FREE_CHAT_REPLY_TIMEOUT_MS', 45_000),
    /** Global daily spend cap shared with the LLM gateway (llm_calls is the ledger). */
    dailyUsdCap: config.llm.dailyUsdCap,
  },
};

/** What would make this console unsafe to run in public; empty when it may start. */
export function hostedProblems(s: typeof settings = settings, raw = { sessionSecret }, c = config): string[] {
  // A sandbox-only process loads this module (server.ts imports every role) but never serves the console.
  if (!s.publicDemo || c.role === 'sandbox') return [];
  const problems = hostedConfigProblems(c);
  if (raw.sessionSecret.length < 32) problems.push('SESSION_SECRET must be set (at least 32 characters)');
  if (!s.cookieSecure) problems.push('SESSION_COOKIE_SECURE must not be off');
  if (!s.clientIpHeader)
    problems.push('CLIENT_IP_HEADER must name the proxy header carrying the client address');
  if (s.session.maxConcurrent <= 0 || s.session.maxConcurrent > 100)
    problems.push('MAX_CONCURRENT_SESSIONS must be between 1 and 100');
  if (s.session.createPerClient <= 0) problems.push('SESSIONS_PER_CLIENT must be at least 1');
  if (s.session.scenarioStarts <= 0) problems.push('SCENARIO_STARTS_PER_WINDOW must be at least 1');
  return problems;
}

const problems = hostedProblems();
if (problems.length) throw new Error(`PUBLIC_DEMO=true but: ${problems.join('; ')}`);
