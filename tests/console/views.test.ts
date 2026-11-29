import { describe, expect, it } from 'vitest';
import type { ConsoleEvent } from '../../contracts/events.js';
import { opportunityFrom } from '../../src/console/outcomes.js';
import { scenarios } from '../../src/console/scenarios/catalog.js';
import { auPhone, money, offset } from '../../src/console/views/format.js';
import { type WorkspaceView, workspace } from '../../src/console/views/page.js';
import { traceRow } from '../../src/console/views/trace.js';

const emptyOutcomes = {
  opportunity: null,
  bookings: [],
  tasks: [],
  notes: [],
  job: null,
  roi: {
    firstReplySeconds: null,
    smsSent: 0,
    segments: 0,
    enrolled: 0,
    quotedCents: 0,
    replied: 0,
    reopenedCents: 0,
    booked: 0,
    invoicedCents: 0,
    spendCents: 0,
    blocked: 0,
    held: 0,
  },
  ledger: [],
  incidents: [],
  emails: [],
};

const event: ConsoleEvent = {
  event_id: 41,
  tenant_id: 'v-abc-1',
  client_id: 'stringybark-plumbing',
  type: 'sms.sent',
  summary: 'SMS sent <script>alert(1)</script>',
  workflow_id: 'sub-send-sms',
  execution_id: '123',
  node: 'Send via GHL',
  conversation_id: null,
  contact_id: null,
  payload: { to: '+61491570156' },
  created_at: '2026-12-01T00:00:04.200Z',
};

const view = (over: Partial<WorkspaceView> = {}): WorkspaceView => ({
  tenantId: 'v-abc-1',
  kind: 'idle',
  baseMs: Date.parse('2026-12-01T00:00:00Z'),
  events: [],
  phoneItems: [],
  phone: null,
  outcomes: emptyOutcomes,
  chat: { enabled: false, remaining: 8, limit: 8, awaiting: false, maxChars: 306 },
  scenarios: scenarios(),
  demoNow: '2026-11-27T23:00:00.000Z',
  warmup: { state: 'ready' },
  ...over,
});

describe('console views', () => {
  it('offers all eight scenarios and connects SSE for this tenant only', () => {
    const out = workspace(view()).value;
    expect(out.match(/hx-post="\/scenarios\/s[1-8]-/g)).toHaveLength(8);
    expect(out).toContain('sse-connect="/events/stream?w=v-abc-1&amp;after=0"');
  });

  it('shows the demo clock and a replay-mode note instead of a dead composer when free chat is off', () => {
    const out = workspace(view()).value;
    expect(out).toContain('demo time');
    // The comma after the weekday depends on the runtime's locale data, so it is not pinned.
    expect(out).toMatch(/Sat,? 28 Nov/);
    expect(out).toContain('10:00');
    expect(out).toContain('Replay mode');
    expect(out).not.toContain('id="chat-text"');
    const on = workspace(
      view({ chat: { enabled: true, remaining: 8, limit: 8, awaiting: false, maxChars: 306 } }),
    ).value;
    expect(on).toContain('id="chat-text"');
    expect(on).not.toContain('Replay mode');
  });

  it("keeps the free-message count where a phone refresh updates it, and names the visitor's number in a chat", () => {
    // A text refreshes only the phone screen (#screen), so a count printed in the pane header would go stale.
    const chat = workspace(
      view({
        kind: 'chat',
        phone: '+61491579455',
        chat: { enabled: true, remaining: 5, limit: 8, awaiting: false, maxChars: 306 },
      }),
    ).value;
    const head = chat.slice(chat.indexOf('class="pane-head"'), chat.indexOf('id="screen"'));
    expect(head).toContain('you are 0491 579 455');
    expect(head).not.toMatch(/messages left/);
    const screen = chat.slice(chat.indexOf('id="screen"'));
    expect(screen).toContain('Text Sam as a customer (5 left)');
  });

  it('explains a deliberate no-reply on the phone without calling it a demo limit', () => {
    const chat = { enabled: true, remaining: 6, limit: 8, awaiting: false, maxChars: 306 };
    const opted = workspace(
      view({ kind: 'chat', phone: '+61491579455', chat: { ...chat, fallback: 'opted_out' } }),
    ).value;
    expect(opted).toContain('You opted out');
    expect(opted).not.toMatch(/didn’t reply in time|Demo limit/);
    expect(opted).not.toContain('Run the missed-call scenario');
    const skipped = workspace(
      view({ kind: 'chat', phone: '+61491579455', chat: { ...chat, fallback: 'no_reply_needed' } }),
    ).value;
    expect(skipped).toContain('on purpose');
    const suppressed = workspace(
      view({ kind: 'chat', phone: '+61491579455', chat: { ...chat, fallback: 'suppressed' } }),
    ).value;
    expect(suppressed).toContain('This number opted out');
    expect(suppressed).not.toContain('Run the missed-call scenario');
    const late = workspace(
      view({ kind: 'chat', phone: '+61491579455', chat: { ...chat, fallback: 'no_reply' } }),
    ).value;
    expect(late).toContain('Run the missed-call scenario');
  });

  it('escapes event text and links the workflow and the execution', () => {
    const row = traceRow(event, Date.parse('2026-12-01T00:00:00Z')).value;
    expect(row).not.toContain('<script>');
    expect(row).toContain('&lt;script&gt;');
    expect(row).toContain('+4.2s');
    expect(row).toContain('href="/workflows/sub-send-sms"');
    expect(row).toContain('/workflow/sub-send-sms/executions/123');
  });

  it('formats Australian numbers, money and offsets', () => {
    expect(auPhone('+61491570156')).toBe('0491 570 156');
    expect(auPhone('+61355501234')).toBe('(03) 5550 1234');
    expect(money(22000)).toBe('$220');
    expect(money(12950)).toBe('$129.50');
    expect(offset(65_000, 0)).toBe('+1:05');
  });

  it('builds the opportunity card from CRM events, Won wins', () => {
    const opp = opportunityFrom([
      {
        type: 'crm.opportunity_upserted',
        payload: { stage: 'booked', name: 'HWS leak', value_cents: 22000 },
        created_at: '2026-12-01T00:00:00Z',
      },
      { type: 'crm.opportunity_won', payload: { monetaryValue: 486.5 }, created_at: '2026-12-02T00:00:00Z' },
    ]);
    expect(opp).toMatchObject({ name: 'HWS leak', stage: 'won', won: true, valueCents: 48650 });
  });
});
