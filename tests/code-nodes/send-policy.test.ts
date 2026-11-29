import { describe, expect, it } from 'vitest';
import { classifyExistingSend, decideSend, type SendPolicyInput } from '../../src/code-nodes/send-policy.js';

const hours = {
  conversational: {
    days: [
      'mon',
      'tue',
      'wed',
      'thu',
      'fri',
      'sat',
      'sun',
    ] as SendPolicyInput['hours']['conversational']['days'],
    start: '08:00',
    end: '20:00',
  },
  reactivation: {
    days: ['tue', 'wed', 'thu'] as SendPolicyInput['hours']['reactivation']['days'],
    start: '09:00',
    end: '17:00',
  },
};
// Tuesday 1 Dec 2026, 10:00 in Melbourne.
const base: SendPolicyInput = {
  purpose: 'conversational',
  body: 'Hi, Sam from Stringybark here.',
  now: '2026-11-30T23:00:00Z',
  max_segments: 2,
  client_timezone: 'Australia/Melbourne',
  hours,
  contact: { state: 'VIC' },
  suppressed_channels: [],
  consent_basis: null,
  marketing_sends_last_7_days: 0,
  marketing_touches_per_week: 2,
  already_sent: false,
};

describe('decideSend', () => {
  it('sends a normal conversational reply', () => {
    expect(decideSend(base)).toMatchObject({
      decision: 'send',
      reason: null,
      timezone: 'Australia/Melbourne',
    });
  });

  it('treats a repeated business key as a duplicate before anything else', () => {
    expect(decideSend({ ...base, already_sent: true, suppressed_channels: ['all'] }).decision).toBe(
      'duplicate',
    );
  });

  it('blocks suppressed contacts on every purpose except emergency safety scripts', () => {
    for (const purpose of ['conversational', 'marketing', 'transactional'] as const) {
      expect(decideSend({ ...base, purpose, suppressed_channels: ['sms'] })).toMatchObject({
        decision: 'blocked',
        reason: 'suppressed',
      });
    }
    expect(decideSend({ ...base, suppressed_channels: ['email'] }).decision).toBe('send');
    expect(decideSend({ ...base, purpose: 'emergency', suppressed_channels: ['all'] }).decision).toBe('send');
  });

  it('needs consent on record for marketing, and withdrawn consent blocks', () => {
    const marketing = { ...base, purpose: 'marketing' as const };
    expect(decideSend(marketing)).toMatchObject({ decision: 'blocked', reason: 'no_consent' });
    expect(decideSend({ ...marketing, consent_basis: 'inferred' }).decision).toBe('send');
    expect(decideSend({ ...base, consent_basis: 'withdrawn' })).toMatchObject({
      reason: 'consent_withdrawn',
    });
  });

  it('blocks bodies over the segment cap and empty bodies', () => {
    expect(decideSend({ ...base, body: 'x'.repeat(320) })).toMatchObject({
      decision: 'blocked',
      reason: 'too_many_segments',
    });
    expect(decideSend({ ...base, body: '👍' })).toMatchObject({ decision: 'blocked', reason: 'empty_body' });
  });

  it('holds marketing outside the reactivation window, in the recipient timezone, with a retry time', () => {
    // 08:30 Tuesday in Brisbane (QLD has no daylight saving).
    const r = decideSend({
      ...base,
      purpose: 'marketing',
      consent_basis: 'express',
      contact: { state: 'QLD' },
      now: '2026-11-30T22:30:00Z',
    });
    expect(r).toMatchObject({
      decision: 'held',
      reason: 'outside_window',
      retry_at: '2026-11-30T23:00:00.000Z',
    });
  });

  it('holds marketing to an unknown timezone, but replies fall back to the business timezone', () => {
    expect(
      decideSend({ ...base, purpose: 'marketing', consent_basis: 'express', contact: null }),
    ).toMatchObject({
      decision: 'held',
      reason: 'unknown_timezone',
    });
    expect(decideSend({ ...base, contact: null })).toMatchObject({
      decision: 'send',
      timezone: 'Australia/Melbourne',
    });
  });

  it('holds conversational replies at night and sends emergencies any time', () => {
    const night = { ...base, now: '2026-12-01T12:00:00Z' }; // 23:00 Melbourne
    expect(decideSend(night)).toMatchObject({ decision: 'held', reason: 'outside_window' });
    expect(decideSend({ ...night, purpose: 'emergency' }).decision).toBe('send');
  });

  it('holds marketing once the weekly per-contact cap is reached', () => {
    const r = decideSend({
      ...base,
      purpose: 'marketing',
      consent_basis: 'express',
      marketing_sends_last_7_days: 2,
    });
    expect(r).toMatchObject({ decision: 'held', reason: 'weekly_cap_reached' });
  });

  it('returns the normalised body that will actually be sent', () => {
    expect(decideSend({ ...base, body: 'Tue 9–11am?' }).sms).toMatchObject({
      normalised_body: 'Tue 9-11am?',
      encoding: 'GSM-7',
      segments: 1,
    });
  });
});

describe('classifyExistingSend', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const soon = '2026-12-01T00:00:20Z';
  const past = '2026-11-30T23:59:00Z';
  it('treats a missing, failed or refused message as free to claim', () => {
    expect(classifyExistingSend(null, now)).toBe('none');
    expect(classifyExistingSend({ dispatch_state: 'failed' }, now)).toBe('none');
    expect(classifyExistingSend({ dispatch_state: 'rejected' }, now)).toBe('none');
  });
  it('reports an accepted message as a duplicate, whatever its deadline', () => {
    expect(classifyExistingSend({ dispatch_state: 'accepted', dispatch_until: null }, now)).toBe('accepted');
    expect(classifyExistingSend({ status: 'sent' }, now)).toBe('accepted');
  });
  it('leaves a live claim or attempt alone', () => {
    expect(classifyExistingSend({ dispatch_state: 'claimed', dispatch_until: soon }, now)).toBe(
      'in_progress',
    );
    expect(classifyExistingSend({ dispatch_state: 'dispatching', dispatch_until: soon }, now)).toBe(
      'in_progress',
    );
    expect(classifyExistingSend({ dispatch_state: 'retry_wait', dispatch_until: soon }, now)).toBe(
      'in_progress',
    );
  });
  it('takes over a claim that expired before any attempt', () => {
    expect(classifyExistingSend({ dispatch_state: 'claimed', dispatch_until: past }, now)).toBe('none');
    expect(classifyExistingSend({ status: 'queued', created_at: '2026-11-30T23:50:00Z' }, now)).toBe('none');
  });
  it('reconciles an attempt that never got an answer, and an unknown outcome', () => {
    expect(classifyExistingSend({ dispatch_state: 'dispatching', dispatch_until: past }, now)).toBe(
      'reconcile',
    );
    expect(classifyExistingSend({ dispatch_state: 'unknown', dispatch_until: null }, now)).toBe('reconcile');
  });
});
