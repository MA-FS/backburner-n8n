import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeWindow,
  money,
  parsePack,
  promptVars,
  render,
  renderPack,
} from '../../src/code-nodes/agent-prompt.js';
import { checkReply } from '../../src/code-nodes/agent-reply.js';
import { describeSlot, describeSlots } from '../../src/code-nodes/calendar.js';

const pack = (name: string) => readFileSync(join(import.meta.dirname, '../../prompts', `${name}.md`), 'utf8');

const config = {
  display_name: 'Stringybark Plumbing & Gas',
  agent_name: 'Sam',
  sender_name: 'Stringybark',
  vertical: 'plumbing',
  timezone: 'Australia/Melbourne',
  hours: { business: { days: ['tue', 'mon', 'wed', 'thu', 'fri'], start: '07:00', end: '17:30' } },
  service_area: { suburbs: ['Brunswick', 'Coburg'], postcodes: ['3056', '3058'] },
  price_book: [
    { label: 'Call-out', price_cents: 12900 },
    { label: 'Hot water service', price_cents: 22050, from: true },
  ],
  on_call: { name: 'Dave' },
};

describe('prompt packs', () => {
  it('splits a pack into its named templates', () => {
    const p = parsePack(
      'ignored\n<!-- template: system -->\nprompt_version: x@1\nHi\n<!-- template: request -->\n{{a}}\n',
    );
    expect(p).toEqual({ system: 'prompt_version: x@1\nHi', request: '{{a}}' });
  });

  it('fills placeholders, renders unknown ones empty and collapses the blank lines they leave', () => {
    expect(render('Hi {{ name }}.\n\n\n{{missing}}\n\nBye', { name: 'Sam' })).toBe('Hi Sam.\n\nBye');
  });

  it('refuses a missing template and a system prompt that does not name its pack', () => {
    expect(() => renderPack({}, 'system', {}, 'x@1')).toThrow('prompt pack x@1 has no "system" template');
    expect(() => renderPack({ system: 'prompt_version: y@1' }, 'system', {}, 'x@1')).toThrow(
      'must start with "prompt_version: x@1"',
    );
  });

  it.each(['plumbing@1', 'dental@1'])(
    '%s has the replies a turn sends without the model, and they pass the checks',
    (name) => {
      const p = parsePack(pack(name));
      const tz = config.timezone;
      const slots = [
        { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' },
        { start: '2026-11-30T13:00:00+11:00', end: '2026-11-30T15:00:00+11:00' },
      ];
      const vars = promptVars(config, { trigger: 'inbound', now: '2026-11-27T23:00:00Z' });
      const check = (reply: string, booking: (typeof slots)[number] | null) =>
        checkReply({
          reply,
          vertical: config.vertical as 'plumbing',
          timezone: tz,
          slots,
          price_book: [],
          business_hours: config.hours.business,
          max_segments: 2,
          booking,
          now: '2026-11-27T23:00:00Z',
        }).violations;
      const offer = renderPack(p, 'slot_offer', { ...vars, slots: describeSlots(slots, tz) }, name);
      expect(offer).toBe('Thanks. I have Mon 30 Nov, 9-11am or Mon 30 Nov, 1-3pm free. Which suits you?');
      expect(check(offer, null)).toEqual([]);
      const booked = renderPack(
        p,
        'booking_confirmed',
        { ...vars, slot: describeSlot(slots[1] as (typeof slots)[number], tz) },
        name,
      );
      expect(booked).toBe("Thanks, you're booked in for Mon 30 Nov, 1-3pm. - Sam, Stringybark");
      expect(check(booked, slots[1] ?? null)).toEqual([]);
      // The confirmation is a booking claim: without the booking it fails.
      expect(check(booked, null).map((v) => v.code)).toContain('booking_not_made');
    },
  );

  it.each(['plumbing@1', 'dental@1', 'rewrite@1', 'voice-summary@1', 'platform-check@0'])(
    '%s renders its system prompt under its own version',
    (name) => {
      expect(renderPack(parsePack(pack(name)), 'system', {}, name)).toMatch(
        new RegExp(`^prompt_version: ${name}\\n`),
      );
    },
  );
});

describe('prompt variables', () => {
  const vars = (ctx: Partial<Parameters<typeof promptVars>[1]> = {}) =>
    promptVars(config, { trigger: 'inbound', now: '2026-11-28T10:00:00+11:00', ...ctx });

  it('describes the business from its config row', () => {
    expect(vars()).toMatchObject({
      agent_name: 'Sam',
      city: 'Melbourne',
      today_date: '2026-11-28',
      business_hours: 'Mon-Fri 7am-5:30pm',
      suburbs: 'Brunswick, Coburg',
      price_list: '- Call-out: $129 incl. GST\n- Hot water service: from $220.50 incl. GST',
      on_call_name: 'Dave',
    });
  });

  it('tells the model how the conversation started and what is already known', () => {
    const v = vars({
      origin: 'missed_call',
      first_name: 'Aisha',
      fields: { suburb: 'Coburg', owner: true },
      stage: 'offering_slots',
    });
    expect(v.context).toBe(
      [
        'The customer called and nobody could answer, so we texted them back. They are replying to that text.',
        'Their first name is Aisha.',
        'Already known: suburb=Coburg, owner=true.',
        'You have already offered appointment times.',
      ].join('\n'),
    );
    expect(vars().context).toContain('We do not know their name.\nNothing is known about the job yet.');
  });

  it('lists days as a range only when they run on', () => {
    expect(describeWindow({ days: ['mon', 'wed', 'fri'], start: '09:00', end: '12:00' })).toBe(
      'Mon, Wed, Fri 9am-12pm',
    );
    expect(describeWindow(undefined)).toBe('not set');
    expect(money(5000)).toBe('$50');
  });
});
