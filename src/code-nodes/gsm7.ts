// GSM-7 normalisation and SMS segment counting.
//
// Carriers bill per segment. A single GSM-7 SMS holds 160 characters; one curly quote or emoji switches the
// whole message to UCS-2, where a segment holds only 70. Model output is full of those characters (en dashes,
// smart quotes, ellipses), so every outbound body is normalised before it is counted and sent.

/** GSM 03.38 basic character set (one septet each). */
const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';

/** GSM 03.38 extension table: each costs two septets (escape + character). */
const GSM7_EXTENDED = '^{}\\[~]|€\f';

/** Replacements for characters that look like GSM-7 but are not. */
const LOOKALIKES: Record<string, string> = {
  '\u2018': "'", // left single quote
  '\u2019': "'", // right single quote / apostrophe
  '\u201a': "'",
  '\u201b': "'",
  '\u2032': "'", // prime
  '\u00b4': "'", // acute accent
  '`': "'",
  '\u201c': '"', // left double quote
  '\u201d': '"', // right double quote
  '\u201e': '"',
  '\u201f': '"',
  '\u2033': '"',
  '\u00ab': '"',
  '\u00bb': '"',
  '\u2010': '-', // hyphen
  '\u2011': '-', // non-breaking hyphen
  '\u2012': '-', // figure dash
  '\u2013': '-', // en dash
  '\u2014': '-', // em dash
  '\u2015': '-', // horizontal bar
  '\u2212': '-', // minus sign
  '\u2026': '...', // ellipsis
  '\u2022': '-', // bullet
  '\u00b7': '-', // middle dot
  '\u00a0': ' ', // no-break space
  '\u2002': ' ',
  '\u2003': ' ',
  '\u2009': ' ', // thin space
  '\u202f': ' ', // narrow no-break space
  '\u200b': '', // zero-width space
  '\u200d': '', // zero-width joiner
  '\ufeff': '', // byte order mark
  '\u2122': '(TM)',
  '\u00ae': '(R)',
  '\u00a9': '(C)',
  '\t': ' ',
};

const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{FE0E}\u{20E3}]/gu;

export function isGsm7Char(ch: string): boolean {
  return GSM7_BASIC.includes(ch) || GSM7_EXTENDED.includes(ch);
}

/** Septets a character costs in GSM-7 (2 for the extension table), or null if it is not GSM-7. */
function gsm7Septets(ch: string): number | null {
  if (GSM7_EXTENDED.includes(ch)) return 2;
  if (GSM7_BASIC.includes(ch)) return 1;
  return null;
}

/**
 * Rewrites text so it fits GSM-7 where that is possible without changing its meaning: smart quotes and
 * dashes become ASCII, emoji are dropped, accented letters outside GSM-7 lose their accent. Characters with
 * no safe replacement (for example a name in another script) are kept, and the message falls back to UCS-2.
 */
export function normaliseGsm7(text: string): string {
  let out = '';
  for (const ch of text.replace(EMOJI, '')) {
    if (isGsm7Char(ch)) {
      out += ch;
    } else if (ch in LOOKALIKES) {
      out += LOOKALIKES[ch];
    } else {
      const stripped = ch.normalize('NFD').replace(/\p{Mark}/gu, '');
      out += stripped !== '' && [...stripped].every(isGsm7Char) ? stripped : ch;
    }
  }
  return out
    .replace(/[ ]{2,}/g, ' ')
    .replace(/ +([,.!?])/g, '$1')
    .replace(/ *\n */g, '\n')
    .trim();
}

export type SmsEncoding = 'GSM-7' | 'UCS-2';

export function smsEncoding(text: string): SmsEncoding {
  for (const ch of text) if (!isGsm7Char(ch)) return 'UCS-2';
  return 'GSM-7';
}

export type SegmentCount = {
  encoding: SmsEncoding;
  /** Septets (GSM-7) or UTF-16 code units (UCS-2). */
  units: number;
  segments: number;
  /** Characters still free in the last segment. */
  remaining: number;
};

/**
 * Counts segments the way handsets and carriers do. Concatenated messages carry a 6-byte header, so a
 * multi-part GSM-7 segment holds 153 septets (67 UTF-16 units for UCS-2), and an escape sequence or a
 * surrogate pair is never split across two segments.
 */
export function countSegments(text: string): SegmentCount {
  const encoding = smsEncoding(text);
  const costs: number[] = [];
  for (const ch of text) costs.push(encoding === 'GSM-7' ? (gsm7Septets(ch) ?? 1) : ch.length);
  const units = costs.reduce((a, b) => a + b, 0);
  const single = encoding === 'GSM-7' ? 160 : 70;
  const multi = encoding === 'GSM-7' ? 153 : 67;
  if (units === 0) return { encoding, units, segments: 0, remaining: single };
  if (units <= single) return { encoding, units, segments: 1, remaining: single - units };
  let segments = 1;
  let used = 0;
  for (const cost of costs) {
    if (used + cost > multi) {
      segments += 1;
      used = 0;
    }
    used += cost;
  }
  return { encoding, units, segments, remaining: multi - used };
}

export type PreparedSms = {
  normalised_body: string;
  encoding: SmsEncoding;
  segments: number;
  within_cap: boolean;
};

/** Normalises a body and checks it against the client's segment cap (1 or 2). */
export function prepareSms(body: string, maxSegments: number): PreparedSms {
  const normalised = normaliseGsm7(body);
  const { encoding, segments } = countSegments(normalised);
  return { normalised_body: normalised, encoding, segments, within_cap: segments <= maxSegments };
}
