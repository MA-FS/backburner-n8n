// Twilio Programmable Messaging mock (https://api.twilio.com/2010-04-01), mounted at /vendors/twilio.
// Shapes follow https://www.twilio.com/docs/messaging/api/message-resource (checked 2026-11-28):
// form-encoded create with HTTP Basic auth, 201 + Message resource (RFC 2822 dates, string counters),
// signed status callbacks (queued -> sent -> delivered/undelivered), Advanced Opt-Out keywords, 21610 on a
// send to an opted-out recipient.
import { ids, nowFor, onTenantInit, type TenantState, table } from './core.js';
import { onDeliver, postSigned } from './deliver.js';
import type { RouteDef, VendorDef } from './mount.js';
import { DEMO_SECRETS, signTwilio } from './signing.js';
import { rfc2822 } from './time.js';

export const TWILIO_ACCOUNT = {
  sid: process.env.TWILIO_ACCOUNT_SID ?? 'AC00000000000000000000000000000000',
  authToken: DEMO_SECRETS.twilio_auth_token,
  /** SMS-capable numbers on the account (the dental practice's two-way mobile). */
  numbers: ['+61491570110'],
};
const API = '/2010-04-01';
const DOC = 'https://www.twilio.com/docs/messaging/api/message-resource';

type Rec = Record<string, unknown>;

/** Default opt-out / opt-in keywords handled by Twilio's Advanced Opt-Out (case-insensitive, whole body). */
const TWILIO_OPT_OUT = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'];
const TWILIO_OPT_IN = ['START', 'UNSTOP'];

function optOuts(t: TenantState): Set<string> {
  t.meta['twilio:optouts'] ??= new Set();
  return t.meta['twilio:optouts'];
}
const pairKey = (from: string, to: string) => `${from}|${to}`;

onDeliver('twilio', (t, _input, body) => {
  const from = String(body.From ?? '');
  const to = String(body.To ?? '');
  const word = String(body.Body ?? '')
    .trim()
    .toUpperCase();
  if (!from || !to || !word) return;
  if (TWILIO_OPT_OUT.includes(word)) optOuts(t).add(pairKey(to, from));
  if (TWILIO_OPT_IN.includes(word)) optOuts(t).delete(pairKey(to, from));
});

onTenantInit((t) => {
  table(t, 'twilio', 'account').set(TWILIO_ACCOUNT.sid, {
    sid: TWILIO_ACCOUNT.sid,
    friendly_name: 'Quandong Street Dental (demo)',
    status: 'active',
  });
});

// GSM 03.38 basic set plus the extension table (extension characters count twice). The basic set here has no
// ESC (0x1B), so a body containing one is counted as UCS-2.
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';

/**
 * The mock carrier's billing policy for num_segments (GSM-7: 160 / 153 per part; UCS-2: 70 / 67 UTF-16 units).
 * Parts are units divided by the part size, and an empty body bills as one segment. The console's counter
 * (src/console/gsm7.ts) and the workflows' sender (src/code-nodes/gsm7.ts) each keep their own policy.
 */
export function segmentsOf(body: string): { segments: number; encoding: 'GSM-7' | 'UCS-2' } {
  const chars = [...body];
  const gsm = chars.every((ch) => GSM_BASIC.includes(ch) || GSM_EXT.includes(ch));
  if (gsm) {
    const units = chars.reduce((n, ch) => n + (GSM_EXT.includes(ch) ? 2 : 1), 0);
    return { segments: units <= 160 ? 1 : Math.ceil(units / 153), encoding: 'GSM-7' };
  }
  const units = chars.reduce((n, ch) => n + ((ch.codePointAt(0) ?? 0) > 0xffff ? 2 : 1), 0);
  return { segments: units <= 70 ? 1 : Math.ceil(units / 67), encoding: 'UCS-2' };
}

const E164 = /^\+[1-9]\d{6,14}$/;
/** Australian landlines cannot receive SMS: the carrier reports undelivered (30006). */
const isAuLandline = (n: string) => /^\+61[2378]\d{8}$/.test(n);

function resource(m: Rec): Rec {
  const { __callback: _cb, ...rest } = m;
  return rest;
}

function scheduleCallbacks(t: TenantState, m: Rec) {
  const url = m.__callback as string | undefined;
  if (!url) return;
  const steps: Array<{ after: number; status: string; error?: number }> = isAuLandline(String(m.to))
    ? [
        { after: 300, status: 'sent' },
        { after: 1200, status: 'undelivered', error: 30006 },
      ]
    : [
        { after: 300, status: 'sent' },
        { after: 1200, status: 'delivered' },
      ];
  for (const s of steps) {
    setTimeout(() => {
      m.status = s.status;
      m.date_updated = rfc2822(nowFor(t));
      if (s.status === 'sent') m.date_sent = rfc2822(nowFor(t));
      if (s.error) {
        m.error_code = s.error;
        m.error_message = 'Landline or unreachable carrier';
      }
      const params: Record<string, string> = {
        AccountSid: String(m.account_sid),
        ApiVersion: '2010-04-01',
        From: String(m.from),
        To: String(m.to),
        MessageSid: String(m.sid),
        SmsSid: String(m.sid),
        MessageStatus: s.status,
        SmsStatus: s.status,
      };
      if (s.error) params.ErrorCode = String(s.error);
      if (s.status === 'delivered' || s.status === 'undelivered') params.RawDlrDoneDate = dlrDate(nowFor(t));
      const body = new URLSearchParams(params).toString();
      postSigned(
        url,
        body,
        'application/x-www-form-urlencoded',
        signTwilio(url, params, TWILIO_ACCOUNT.authToken),
        t.id,
      ).catch((err: Error) =>
        console.error(`[vendors/twilio] status callback to ${url} failed: ${err.message}`),
      );
    }, s.after).unref?.();
  }
}

/** RawDlrDoneDate: YYMMDDhhmm (UTC). */
function dlrDate(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

const routes: RouteDef[] = [
  {
    method: 'POST',
    path: `${API}/Accounts/{AccountSid}/Messages.json`,
    summary: 'Send an SMS (form-encoded To, From or MessagingServiceSid, Body, StatusCallback)',
    doc: `${DOC}#create-a-message-resource`,
    handler: (x) => {
      const b = x.body;
      const to = String(b.To ?? '').trim();
      const from = String(b.From ?? '').trim();
      const text = String(b.Body ?? '');
      if (!to) return x.error(400, "A 'To' phone number is required.", { code: 21604 });
      if (!E164.test(to)) return x.error(400, `Invalid 'To' Phone Number: ${to}`, { code: 21211 });
      if (!from && !b.MessagingServiceSid)
        return x.error(400, "A 'From' phone number is required.", { code: 21603 });
      if (from && !TWILIO_ACCOUNT.numbers.includes(from)) {
        return x.error(
          400,
          `The From phone number ${from} is not a valid, SMS-capable inbound phone number or short code for your account.`,
          { code: 21606 },
        );
      }
      if (!text && !b.MediaUrl && !b.ContentSid)
        return x.error(400, 'Message body is required.', { code: 21602 });
      if (text.length > 1600)
        return x.error(400, 'The concatenated message body exceeds the 1600 character limit.', {
          code: 21617,
        });
      const sender = from || TWILIO_ACCOUNT.numbers[0] || '';
      if (optOuts(x.tenant).has(pairKey(sender, to)))
        return x.error(400, 'Attempt to send to unsubscribed recipient', { code: 21610 });
      if (b.StatusCallback && !/^https?:\/\/[^_/]+(\/|$)/.test(String(b.StatusCallback))) {
        return x.error(400, 'The StatusCallback URL is not valid.', { code: 21609 });
      }
      const now = rfc2822(x.now);
      const sid = ids.twilio('SM');
      const seg = segmentsOf(text);
      const m: Rec = {
        account_sid: x.params.AccountSid,
        api_version: '2010-04-01',
        body: text,
        date_created: now,
        date_sent: null,
        date_updated: now,
        direction: 'outbound-api',
        error_code: null,
        error_message: null,
        from: sender,
        messaging_service_sid: b.MessagingServiceSid ?? null,
        num_media: '0',
        num_segments: String(seg.segments),
        price: null,
        price_unit: 'USD',
        sid,
        status: b.MessagingServiceSid ? 'accepted' : 'queued',
        subresource_uris: { media: `${API}/Accounts/${x.params.AccountSid}/Messages/${sid}/Media.json` },
        to,
        uri: `${API}/Accounts/${x.params.AccountSid}/Messages/${sid}.json`,
        __callback: b.StatusCallback ? String(b.StatusCallback) : undefined,
      };
      table(x.tenant, 'twilio', 'message').set(sid, m);
      scheduleCallbacks(x.tenant, m);
      return x.c.json(resource(m), 201);
    },
  },
  {
    method: 'GET',
    path: `${API}/Accounts/{AccountSid}/Messages.json`,
    summary:
      'List messages, newest first, filtered by To, From and DateSent (used to find where a send landed)',
    doc: `${DOC}#read-multiple-message-resources`,
    handler: (x) => {
      const to = x.query.get('To');
      const from = x.query.get('From');
      const sentOn = x.query.get('DateSent');
      const sentAfter = x.query.get('DateSent>');
      const pageSize = Math.min(Number(x.query.get('PageSize') ?? 50) || 50, 1000);
      const day = (m: Rec) => new Date(String(m.date_created)).toISOString().slice(0, 10);
      const list = [...table(x.tenant, 'twilio', 'message').values()]
        .filter((m) => m.account_sid === x.params.AccountSid)
        .filter((m) => (!to || m.to === to) && (!from || m.from === from))
        .filter((m) => (!sentOn || day(m) === sentOn) && (!sentAfter || day(m) >= sentAfter))
        .sort((a, b) => Date.parse(String(b.date_created)) - Date.parse(String(a.date_created)));
      const page = list.slice(0, pageSize);
      const uri = `${API}/Accounts/${x.params.AccountSid}/Messages.json?PageSize=${pageSize}&Page=0`;
      return x.c.json({
        messages: page.map((m) => resource(m)),
        end: Math.max(0, page.length - 1),
        first_page_uri: uri,
        next_page_uri: null,
        page: 0,
        page_size: pageSize,
        previous_page_uri: null,
        start: 0,
        uri,
      });
    },
  },
  {
    method: 'GET',
    path: `${API}/Accounts/{AccountSid}/Messages/{MessageSid}.json`,
    summary: 'Fetch a message (status, error_code, num_segments)',
    doc: `${DOC}#fetch-a-message-resource`,
    handler: (x) => {
      const m = table(x.tenant, 'twilio', 'message').get(String(x.params.MessageSid));
      if (!m || m.account_sid !== x.params.AccountSid) {
        return x.error(
          404,
          `The requested resource ${API}/Accounts/${x.params.AccountSid}/Messages/${x.params.MessageSid}.json was not found`,
          { code: 20404 },
        );
      }
      return x.c.json(resource(m));
    },
  },
];

const TWILIO_CODES: Record<number, number> = {
  400: 21000,
  401: 20003,
  403: 20003,
  404: 20404,
  429: 20429,
  500: 20500,
  502: 20500,
  503: 20503,
  504: 20500,
};

export const twilio: VendorDef = {
  id: 'twilio',
  title: 'Twilio Programmable Messaging',
  baseUrl: 'https://api.twilio.com',
  docs: DOC,
  errorBody: (status, message, extra) => {
    const code = typeof extra?.code === 'number' ? extra.code : (TWILIO_CODES[status] ?? 20500);
    const text = status === 401 ? 'Authenticate' : message;
    return { code, message: text, more_info: `https://www.twilio.com/docs/errors/${code}`, status };
  },
  auth: (x) => {
    const m = /^Basic\s+(.+)$/i.exec(x.c.req.header('authorization') ?? '');
    const [user, pass] = m
      ? Buffer.from(m[1] as string, 'base64')
          .toString('utf8')
          .split(':', 2)
      : [];
    if (user === TWILIO_ACCOUNT.sid && pass === TWILIO_ACCOUNT.authToken && x.params.AccountSid === user)
      return { account: user };
    return x.c.json(
      {
        code: 20003,
        message: 'Authenticate',
        more_info: 'https://www.twilio.com/docs/errors/20003',
        status: 401,
      },
      401,
    );
  },
  rateLimits: [],
  routes,
};
