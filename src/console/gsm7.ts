// SMS length maths for the phone's segment counter and the free-chat length limit. The same functions run on
// the server (the /chat route, tests, message bubbles) and in the browser (serialised into the page with
// Function.prototype.toString), so each must stay self-contained: no imports, no references to module-level
// values.
//
// GSM 03.38: 160 septets in one segment, 153 per segment once a message is split (the UDH takes 7).
// Extension-table characters (^ { } \ [ ] ~ | € and form feed) cost two septets. Anything outside the
// table switches the whole message to UCS-2: 70 UTF-16 units in one segment, 67 per segment when split.
//
// This is the phone's display policy, an estimate as the visitor types: segments are units divided by the
// per-segment size, an empty message is 0 segments, and ESC (0x1B) counts as one basic septet. The workflows'
// sender (src/code-nodes/gsm7.ts) packs whole characters instead, so where an extension character or a
// surrogate pair would straddle a segment boundary it can count one segment more than this does.

export type SmsInfo = {
  encoding: 'GSM-7' | 'UCS-2';
  /** Septets (GSM-7) or UTF-16 code units (UCS-2). */
  units: number;
  segments: number;
  /** Units left before the next segment starts. */
  remaining: number;
  /** Characters that forced UCS-2 (deduplicated, in order of appearance). */
  offenders: string[];
};

export function smsInfo(text: string): SmsInfo {
  const basic =
    '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
  const extended = '^{}\\[~]|€\f';
  let septets = 0;
  const offenders: string[] = [];
  for (const ch of text) {
    if (basic.includes(ch)) septets += 1;
    else if (extended.includes(ch)) septets += 2;
    else if (!offenders.includes(ch)) offenders.push(ch);
  }
  if (offenders.length === 0) {
    const segments = septets === 0 ? 0 : septets <= 160 ? 1 : Math.ceil(septets / 153);
    const capacity = segments <= 1 ? 160 : segments * 153;
    return { encoding: 'GSM-7', units: septets, segments, remaining: capacity - septets, offenders };
  }
  const units = text.length; // UTF-16 code units; emoji outside the BMP count as two
  const segments = units <= 70 ? 1 : Math.ceil(units / 67);
  const capacity = segments <= 1 ? 70 : segments * 67;
  return { encoding: 'UCS-2', units, segments, remaining: capacity - units, offenders };
}

/** A free-chat text as it is sent: runs of whitespace collapsed to one space, trimmed. */
export function chatText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Whether a free-chat text (as sent, see chatText) may be sent: at most two segments and at most `maxUnits`
 * septets or UTF-16 units. The composer and the /chat route apply this same rule.
 */
export function chatFits(info: SmsInfo, maxUnits: number): boolean {
  return info.segments <= 2 && info.units <= maxUnits;
}
