import { describe, expect, it } from 'vitest';
import { verifyTwilio } from '../../src/sandbox/vendors/signing.js';
import { segmentsOf } from '../../src/sandbox/vendors/twilio.js';
import { call, newTenant, receiver, TOKENS } from './helpers.js';

const SID = 'AC00000000000000000000000000000000';
const MESSAGES = `/2010-04-01/Accounts/${SID}/Messages.json`;
/** A Twilio Message resource. */
type TwilioMessage = { sid: string; status: string; date_created: string; uri: string };
/** Twilio's error body. */
type TwilioError = { code: number; message: string };
/** Twilio's message list reply. */
type TwilioMessageList = { messages: TwilioMessage[] };

/** Sends a message; the reply is a Message resource, or `TwilioError` when the send is refused. */
const tw = <T = TwilioMessage>(t: string, form: Record<string, string>, auth = TOKENS.twilio) =>
  call<T>(t, 'twilio', MESSAGES, { form, headers: { authorization: auth } });

describe('Twilio Messages', () => {
  it('needs Basic auth for the account in the path (20003)', async () => {
    const res = await call(newTenant(), 'twilio', MESSAGES, {
      form: { To: '+61491572665', From: '+61491570110', Body: 'hi' },
    });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({
      code: 20003,
      message: 'Authenticate',
      more_info: 'https://www.twilio.com/docs/errors/20003',
      status: 401,
    });
    const wrongAccount = await call(
      newTenant(),
      'twilio',
      '/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json',
      { form: { To: '+61491572665' }, headers: { authorization: TOKENS.twilio } },
    );
    expect(wrongAccount.status).toBe(401);
  });

  it('creates a message: 201, Message resource with RFC 2822 dates and string counters', async () => {
    const res = await tw(newTenant(), {
      To: '+61491572665',
      From: '+61491570110',
      Body: 'Hi from Quandong Street Dental. Reply STOP to opt out.',
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({
      account_sid: SID,
      api_version: '2010-04-01',
      direction: 'outbound-api',
      from: '+61491570110',
      to: '+61491572665',
      status: 'queued',
      num_segments: '1',
      num_media: '0',
      error_code: null,
      price: null,
    });
    expect(res.json.sid).toMatch(/^SM[0-9a-f]{32}$/);
    expect(res.json.date_created).toMatch(
      /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/,
    );
    expect(res.json.uri).toBe(`/2010-04-01/Accounts/${SID}/Messages/${res.json.sid}.json`);
  });

  it('lists messages filtered by To and From, newest first, under `messages`', async () => {
    const t = newTenant();
    const sent = await tw(t, { To: '+61491572665', From: '+61491570110', Body: 'Find me later' });
    await tw(t, { To: '+61491573770', From: '+61491570110', Body: 'Someone else' });
    const list = await call<TwilioMessageList>(
      t,
      'twilio',
      `${MESSAGES}?To=%2B61491572665&From=%2B61491570110&PageSize=20`,
      {
        headers: { authorization: TOKENS.twilio },
      },
    );
    expect(list.status).toBe(200);
    expect(list.json.messages).toHaveLength(1);
    expect(list.json.messages[0]).toMatchObject({
      sid: sent.json.sid,
      body: 'Find me later',
      to: '+61491572665',
    });
    expect(list.json).toMatchObject({ page: 0, page_size: 20, next_page_uri: null });
  });

  it('returns Twilio error codes for invalid sends', async () => {
    const t = newTenant();
    expect((await tw<TwilioError>(t, { From: '+61491570110', Body: 'x' })).json.code).toBe(21604);
    expect((await tw<TwilioError>(t, { To: '0491572665', From: '+61491570110', Body: 'x' })).json.code).toBe(
      21211,
    );
    expect(
      (await tw<TwilioError>(t, { To: '+61491572665', From: '+61491570006', Body: 'x' })).json.code,
    ).toBe(21606);
    expect((await tw<TwilioError>(t, { To: '+61491572665', From: '+61491570110' })).json.code).toBe(21602);
    const fetched = await call(
      t,
      'twilio',
      `/2010-04-01/Accounts/${SID}/Messages/SM00000000000000000000000000000000.json`,
      { headers: { authorization: TOKENS.twilio } },
    );
    expect(fetched.json).toMatchObject({ code: 20404, status: 404 });
  });

  it('counts segments like the carrier (GSM-7 160/153, UCS-2 70/67)', () => {
    expect(segmentsOf('a'.repeat(160))).toEqual({ segments: 1, encoding: 'GSM-7' });
    expect(segmentsOf('a'.repeat(161))).toEqual({ segments: 2, encoding: 'GSM-7' });
    expect(segmentsOf('[]'.repeat(40))).toEqual({ segments: 1, encoding: 'GSM-7' });
    expect(segmentsOf('9–11am')).toEqual({ segments: 1, encoding: 'UCS-2' });
    expect(segmentsOf(`${'a'.repeat(70)}’`)).toEqual({ segments: 2, encoding: 'UCS-2' });
  });

  it('posts signed status callbacks: sent, then delivered (undelivered 30006 for a landline)', async () => {
    const hook = await receiver();
    try {
      const t = newTenant();
      const cb = `${hook.base}/webhook/twilio/message-status`;
      const res = await tw(t, {
        To: '+61491572665',
        From: '+61491570110',
        Body: 'Reminder: check-up Thursday 9am',
        StatusCallback: cb,
      });
      const land = await tw(t, {
        To: '+61355501001',
        From: '+61491570110',
        Body: 'Reminder',
        StatusCallback: cb,
      });
      const got = await hook.waitFor(4);
      expect(got).toHaveLength(4);
      for (const r of got) {
        const params = new URLSearchParams(r.body);
        expect(
          verifyTwilio('twilio-local-auth-token', cb, params, String(r.headers['x-twilio-signature'])),
        ).toBe(true);
      }
      const statuses = got.map((r) => Object.fromEntries(new URLSearchParams(r.body)));
      expect(statuses.filter((s) => s.MessageSid === res.json.sid).map((s) => s.MessageStatus)).toEqual([
        'sent',
        'delivered',
      ]);
      const failed = statuses.find(
        (s) => s.MessageSid === land.json.sid && s.MessageStatus === 'undelivered',
      );
      expect(failed?.ErrorCode).toBe('30006');
      const after = await call<TwilioMessage>(
        t,
        'twilio',
        `/2010-04-01/Accounts/${SID}/Messages/${res.json.sid}.json`,
        {
          headers: { authorization: TOKENS.twilio },
        },
      );
      expect(after.json.status).toBe('delivered');
    } finally {
      await hook.close();
    }
  });
});
