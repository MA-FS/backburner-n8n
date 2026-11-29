// Unit tests for the deterministic parts of the campaign workflows, run from the workflow JSON itself:
// the opt-out rules that run before any model call, and the message copy every touch is rendered from.
import { describe, expect, it } from 'vitest';
import { runCodeNode } from '../support/code-node.js';

const classifyRule = async (text: string) => {
  const out = (await runCodeNode('campaign-reply-classify', 'Check opt-out rules', {
    nodes: {
      'When called by another workflow': { message_text: text },
      'Load client config': { config: { vertical: 'plumbing' } },
    },
  })) as Array<{ json: { rule: { class: string } | null } }>;
  return out[0]?.json.rule?.class ?? null;
};

describe('emergency rule (before any classification)', () => {
  it.each([
    'kitchen is flooding',
    'Yes still keen but the hot water service just burst, water everywhere',
    'I can smell gas near the meter',
  ])('%j goes to the agent as an emergency', async (text) => {
    expect(await classifyRule(text)).toBe('emergency');
  });
  it('an opt-out still wins over an emergency word', async () => {
    expect(await classifyRule('STOP texting me, the house is flooding enough')).toBe('opt_out');
  });
});

describe('opt-out rules (before any model call)', () => {
  it.each([
    'STOP',
    'stop',
    'Stop.',
    'UNSUBSCRIBE',
    'opt out',
    'pls stop texting me mate',
    'Please stop messaging me',
    "don't text me again",
    'Do not contact me',
    'remove me from your list',
    'take my number off',
    'Not interested, STOP',
    'leave me alone',
    'no more texts thanks',
    'unsubscribe me please',
  ])('"%s" is an opt-out', async (text) => {
    expect(await classifyRule(text)).toBe('opt_out');
  });

  it.each([
    'Yes still keen, can you do next week?',
    'Can someone stop by on Tuesday?',
    'The tap won’t stop dripping',
    'Not right now thanks, maybe after Christmas',
    'How much was it again?',
    'Who is this?',
  ])('"%s" goes to the model', async (text) => {
    expect(await classifyRule(text)).toBeNull();
  });

  it('wrong number is caught by rule', async () => {
    expect(await classifyRule('Sorry, wrong number')).toBe('wrong_number');
  });
});

// GSM 03.38 basic character set (plus the escape-table characters, which cost two septets).
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€';
const septets = (s: string) => [...s].reduce((n, ch) => n + (GSM_EXT.includes(ch) ? 2 : 1), 0);
const segments = (s: string) => (septets(s) <= 160 ? 1 : Math.ceil(septets(s) / 153));

const CLIENTS = {
  plumbing: {
    display_name: 'Stringybark Plumbing & Gas',
    sender_name: 'Stringybark Plumbing',
    agent_name: 'Sam',
    sms_number: '+61491570006',
    client_id: 'stringybark-plumbing',
    settings: { review_url: 'https://example.com/review/stringybark' },
  },
  dental: {
    display_name: 'Quandong Street Dental',
    sender_name: 'Quandong Street Dental',
    agent_name: 'Sam',
    sms_number: '+61491570110',
    client_id: 'quandong-street-dental',
    settings: {},
  },
};

const TEMPLATES: Array<[string, keyof typeof CLIENTS]> = [
  ['stale-quote/sms-1', 'plumbing'],
  ['stale-quote/email-2', 'plumbing'],
  ['stale-quote/sms-3', 'plumbing'],
  ['annual-service/sms-1', 'plumbing'],
  ['annual-service/email-2', 'plumbing'],
  ['annual-service/sms-3', 'plumbing'],
  ['hygiene-recall/sms-1', 'dental'],
  ['hygiene-recall/email-2', 'dental'],
  ['hygiene-recall/sms-3', 'dental'],
  ['review-request/sms-1', 'plumbing'],
];

const render = async (template: string, client: keyof typeof CLIENTS) => {
  const out = (await runCodeNode('campaign-outbox-drain', 'Render message', {
    json: {
      ...CLIENTS[client],
      template,
      channel: template.includes('/email') ? 'email' : 'sms',
      payload: { first_name: 'Charlotte', job_summary: 'hot water system', record_month: 'September' },
    },
  })) as { json: { message: { text: string; subject?: string } } };
  return out.json.message;
};

describe('message copy', () => {
  it.each(TEMPLATES)('%s names the sender and how to opt out', async (template, client) => {
    const m = await render(template, client);
    expect(m.text).toContain(CLIENTS[client].sender_name);
    expect(m.text).toMatch(/STOP/);
    expect(m.text).not.toMatch(/\{[a-z_]+\}/);
    if (template.includes('/email')) {
      expect(m.subject).toBeTruthy();
      expect(m.text.toLowerCase()).toContain('unsubscribe');
    }
  });

  it.each(TEMPLATES.filter(([t]) => t.includes('/sms')))(
    '%s is GSM-7 and fits in two segments',
    async (template, client) => {
      const { text } = await render(template, client);
      for (const ch of text)
        expect(GSM_BASIC + GSM_EXT, `non-GSM character ${JSON.stringify(ch)}`).toContain(ch);
      expect(segments(text)).toBeLessThanOrEqual(2);
    },
  );

  it('the first touch says the assistant is automated', async () => {
    for (const t of ['stale-quote/sms-1', 'annual-service/sms-1'] as const) {
      expect((await render(t, 'plumbing')).text).toMatch(/automated assistant/);
    }
    expect((await render('hygiene-recall/sms-1', 'dental')).text).toMatch(/automated assistant/);
  });

  it('the review request goes to everyone and also invites a private reply', async () => {
    const { text } = await render('review-request/sms-1', 'plumbing');
    expect(text).toContain('https://example.com/review/stringybark');
    expect(text).toMatch(/reply here/i);
  });

  it('dental copy carries no clinical detail', async () => {
    for (const t of ['hygiene-recall/sms-1', 'hygiene-recall/email-2', 'hygiene-recall/sms-3']) {
      const { text } = await render(t, 'dental');
      expect(text).not.toMatch(/filling|root canal|extraction|gum disease|pain|x-ray|treatment plan/i);
    }
  });
});
