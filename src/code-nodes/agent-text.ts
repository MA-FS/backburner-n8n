// Text conditioning shared by the agent's rules: one normalisation, and matching that can skip a negated
// match, so "no gas smell" is not read as a gas smell.

/** Lower-case, straighten quotes, collapse whitespace. */
export function normalise(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

const NEGATION =
  /\b(no|not|isn'?t|aren'?t|wasn'?t|without|never|nothing|hasn'?t|haven'?t|don'?t|doesn'?t|can'?t|cannot|won'?t|unable|unfortunately)\b/;

/** True when the words just before `index` negate the match ("not flooding", "no gas smell"). */
export function negatedAt(text: string, index: number, words = 4): boolean {
  const before = text.slice(0, index).split(/\s+/).filter(Boolean).slice(-words).join(' ');
  return NEGATION.test(before);
}

export function firstMatch(text: string, patterns: RegExp[], allowNegation = false): string | null {
  for (const re of patterns) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(global)) {
      if (allowNegation || !negatedAt(text, m.index ?? 0)) return m[0];
    }
  }
  return null;
}
