import { describe, expect, it } from 'vitest';
import {
  backoffMs,
  classifyCarrierResponse,
  classifySmtpResult,
  reconcileSend,
  retryAfterMs,
} from '../../src/code-nodes/carrier.js';

const now = Date.parse('2026-12-01T00:00:00Z');
const half = () => 0.5;

describe('backoffMs', () => {
  it('honours Retry-After in seconds or as an HTTP date', () => {
    expect(backoffMs(1, { 'Retry-After': '3' }, now)).toBe(3000);
    expect(backoffMs(1, { 'retry-after': new Date(now + 5000).toUTCString() }, now)).toBe(5000);
  });

  it("waits out GHL's 10-second window when the burst allowance is spent", () => {
    expect(
      backoffMs(1, { 'x-ratelimit-remaining': '0', 'x-ratelimit-interval-milliseconds': '10000' }, now),
    ).toBe(10000);
  });

  it('otherwise backs off exponentially with jitter, capped', () => {
    expect(backoffMs(1, {}, now, half)).toBe(750);
    expect(backoffMs(2, {}, now, half)).toBe(1500);
    expect(backoffMs(3, {}, now, half)).toBe(3000);
    expect(backoffMs(20, {}, now, () => 1)).toBe(30000);
  });
});

describe('classifyCarrierResponse', () => {
  it('reads the message id from each provider', () => {
    expect(
      classifyCarrierResponse(
        'ghl',
        { statusCode: 200, body: { conversationId: 'c', messageId: 'msg_1' } },
        1,
        3,
        now,
      ),
    ).toMatchObject({
      outcome: 'sent',
      provider_sid: 'msg_1',
    });
    expect(
      classifyCarrierResponse(
        'twilio',
        { statusCode: 201, body: { sid: 'SM1', status: 'queued' } },
        1,
        3,
        now,
      ),
    ).toMatchObject({
      outcome: 'sent',
      provider_sid: 'SM1',
    });
  });

  it('retries a 429 (refused before anything happened) until attempts run out', () => {
    const r = classifyCarrierResponse(
      'ghl',
      { statusCode: 429, headers: { 'retry-after': '2' }, body: {} },
      1,
      3,
      now,
    );
    expect(r).toMatchObject({ outcome: 'retry', reason: 'carrier_rate_limited', retry_after_ms: 2000 });
    expect(classifyCarrierResponse('ghl', { statusCode: 429 }, 3, 3, now)).toMatchObject({
      outcome: 'failed',
      reason: 'carrier_rate_limited_retries_exhausted',
    });
  });

  it('hands a long Retry-After back to the caller instead of shortening it', () => {
    expect(retryAfterMs({ 'Retry-After': '120' }, now)).toBe(120_000);
    const r = classifyCarrierResponse(
      'ghl',
      { statusCode: 429, headers: { 'retry-after': '120' } },
      1,
      3,
      now,
    );
    expect(r).toMatchObject({ outcome: 'defer', reason: 'carrier_rate_limited', retry_after_ms: 120_000 });
  });

  it('treats a timeout, a 5xx, a 409 or an accepted response without an id as unknown, never as a retry', () => {
    for (const statusCode of [0, 408, 500, 503, 504, 409]) {
      expect(classifyCarrierResponse('ghl', { statusCode }, 1, 3, now).outcome).toBe('unknown');
    }
    expect(classifyCarrierResponse('ghl', { statusCode: 503 }, 3, 3, now).outcome).toBe('unknown');
    // A request that failed on our side (client timeout, reset): no status, so ambiguous, never rejected.
    expect(
      classifyCarrierResponse('ghl', { error: { message: 'timeout' } } as never, 1, 3, now).outcome,
    ).toBe('unknown');
    expect(classifyCarrierResponse('ghl', { statusCode: 200, body: {} }, 1, 3, now)).toMatchObject({
      outcome: 'unknown',
      reason: 'carrier_response_without_id',
    });
  });

  it('never retries a Twilio 21610 opt-out, and suppresses on it', () => {
    const stop = classifyCarrierResponse(
      'twilio',
      { statusCode: 400, body: { code: 21610, message: 'Attempt to send to unsubscribed recipient' } },
      1,
      3,
      now,
    );
    expect(stop).toMatchObject({ outcome: 'rejected', reason: 'carrier_error_21610', suppress: true });
  });

  it('rejects other 4xx with the provider error code', () => {
    expect(
      classifyCarrierResponse('twilio', { statusCode: 400, body: '{"code":21211}' }, 1, 3, now).reason,
    ).toBe('carrier_error_21211');
    expect(classifyCarrierResponse('ghl', { statusCode: 422 }, 1, 3, now).reason).toBe('carrier_http_422');
  });
});

describe('reconcileSend', () => {
  const ghl = (messages: unknown[]) => ({
    statusCode: 200,
    body: { messages: { messages, nextPage: false } },
  });
  const found = { statusCode: 200, body: { conversations: [{ id: 'c-1' }] } };
  const msg = (id: string, body: string, at: string, direction = 'outbound') => ({
    id,
    body,
    direction,
    toNumber: '+61491570156',
    dateAdded: at,
  });
  const attempt = (id: number, body: string, at = '2026-12-01T00:00:00Z') => ({
    attempt_id: id,
    recipient: '+61491570156',
    body,
    started_business_at: at,
  });
  const expected = {
    to: '+61491570156',
    attempts: [attempt(7, 'Hi, Sam here.')],
    knownIds: ['old-1'],
  };
  const look = (messages: unknown) => ({ search: found, messages: messages as never });

  it('finds the message an unanswered attempt delivered, and names that attempt', () => {
    const r = reconcileSend(
      'ghl',
      look(ghl([msg('m-9', 'Hi, Sam here.', '2026-12-01T00:00:03Z')])),
      expected,
    );
    expect(r).toEqual({ result: 'found', attempt_id: 7, provider_sid: 'm-9' });
  });

  it("matches on the text the attempt handed over, not the caller's current text", () => {
    // The first attempt carried the original wording; a retry after the text was edited carried new wording.
    const attempts = [
      attempt(1, 'Thanks, a plumber will text you.'),
      attempt(2, 'Thanks! A plumber will text.'),
    ];
    const r = reconcileSend(
      'ghl',
      look(ghl([msg('m-1', 'Thanks, a plumber will text you.', '2026-12-01T00:00:02Z')])),
      { ...expected, attempts },
    );
    expect(r).toMatchObject({ result: 'found', attempt_id: 1, provider_sid: 'm-1' });
  });

  it('ignores inbound messages, other bodies, ids already recorded and messages from before the attempt', () => {
    const r = reconcileSend(
      'ghl',
      look(
        ghl([
          msg('m-1', 'Hi, Sam here.', '2026-12-01T00:00:03Z', 'inbound'),
          msg('m-2', 'Something else', '2026-12-01T00:00:03Z'),
          msg('old-1', 'Hi, Sam here.', '2026-12-01T00:00:03Z'),
          msg('m-3', 'Hi, Sam here.', '2026-11-30T23:50:00Z'),
        ]),
      ),
      expected,
    );
    expect(r.result).toBe('not_found');
  });

  it('reads Twilio message lists', () => {
    const r = reconcileSend(
      'twilio',
      {
        messages: {
          statusCode: 200,
          body: {
            messages: [
              {
                sid: 'SM9',
                body: 'Hi, Sam here.',
                to: '+61491570156',
                direction: 'outbound-api',
                date_created: 'Tue, 01 Dec 2026 00:00:04 +0000',
              },
            ],
          },
        },
      },
      expected,
    );
    expect(r).toEqual({ result: 'found', attempt_id: 7, provider_sid: 'SM9' });
  });

  it('is not_found only when the provider answered conclusively', () => {
    // GHL with no conversation for the contact: nothing was ever sent to them.
    expect(
      reconcileSend(
        'ghl',
        { search: { statusCode: 200, body: { conversations: [] } }, messages: null },
        expected,
      ).result,
    ).toBe('not_found');
    // A failed search, a failed message list, or no answer at all: inconclusive.
    for (const lookup of [
      { search: { statusCode: 503 }, messages: ghl([]) },
      { search: { statusCode: 200, body: { error: 'x' } }, messages: ghl([]) },
      { search: found, messages: { statusCode: 503 } },
      { search: found, messages: null },
    ]) {
      expect(reconcileSend('ghl', lookup as never, expected)).toMatchObject({
        result: 'inconclusive',
        reason: 'provider_lookup_failed',
      });
    }
    // GHL searched without the contact's id proves nothing either.
    expect(reconcileSend('ghl', look(ghl([])), { ...expected, contactKnown: false })).toMatchObject({
      result: 'inconclusive',
      reason: 'provider_contact_unknown',
    });
    // No attempt on record to compare with.
    expect(reconcileSend('ghl', look(ghl([])), { ...expected, attempts: [] }).result).toBe('inconclusive');
  });

  it('treats a full page of newer messages as inconclusive (the attempt could be on the next page)', () => {
    const page = Array.from({ length: 50 }, (_, i) => msg(`n-${i}`, 'Other', '2026-12-01T00:00:10Z'));
    expect(reconcileSend('ghl', look(ghl(page)), expected)).toMatchObject({
      result: 'inconclusive',
      reason: 'lookup_page_incomplete',
    });
    // The same page reaching back past the attempt is conclusive.
    page[49] = msg('n-49', 'Other', '2026-11-30T20:00:00Z');
    expect(reconcileSend('ghl', look(ghl(page)), expected).result).toBe('not_found');
  });
});

describe('classifySmtpResult', () => {
  it('accepts a relay 250 with the message id', () => {
    expect(
      classifySmtpResult({
        accepted: ['a@example.com'],
        rejected: [],
        messageId: '<x@y>',
        response: '250 Ok',
      }),
    ).toEqual({ outcome: 'accepted', reason: null, provider_sid: '<x@y>' });
  });
  it('rejects only what proves the relay refused before taking the message', () => {
    for (const error of [
      'Mail command failed: 550 sender rejected',
      "Can't send mail - all recipients were rejected: 550 5.1.1 no such user",
      'Invalid login: 535 Authentication failed',
      'connect ECONNREFUSED 10.0.0.1:1025',
      'getaddrinfo ENOTFOUND mail.internal',
      'Message failed: 554 5.7.1 rejected as spam',
    ]) {
      expect(classifySmtpResult({ error }).outcome, error).toBe('rejected');
    }
    expect(classifySmtpResult({ accepted: [], rejected: ['a@example.com'] }).outcome).toBe('rejected');
  });
  it('keeps everything ambiguous unknown: a lost acknowledgement may mean the relay queued it', () => {
    for (const error of [
      'Connection closed unexpectedly',
      'Timeout',
      'read ECONNRESET',
      'Unexpected socket close',
      { message: 'Message failed: 451 4.3.0 try again later' },
      'something nobody has seen before',
    ]) {
      expect(classifySmtpResult({ error }).outcome).toBe('unknown');
    }
  });
});
