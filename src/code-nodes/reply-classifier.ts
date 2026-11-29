// Reading the reply classifier's answer. campaign-reply-classify asks the Messages API for one JSON object,
// {"class", "confidence"}, under a JSON-schema output format. Both attempts are read by this function; what
// happens to an invalid answer is the workflow's choice (the first is asked again, the second falls back).

/** The classes a reactivation reply can get (ReplyClass in contracts/common.ts). */
export const REPLY_CLASSES = ['interested', 'not_now', 'opt_out', 'wrong_number', 'complaint'];

/** The HTTP Request node's output: a Messages API response, or `error` when the call itself failed. */
export type ClassifierResponse = {
  error?: { message?: string } | null;
  content?: Array<{ type: string; text?: string }>;
  model?: string | null;
  usage?: unknown;
};

export type ClassifierAnswer = {
  valid: boolean;
  class: string | null;
  confidence: number;
  source: 'llm';
  /** Why the answer was not usable: an API error, text that is not JSON, an unknown class, no confidence. */
  problem: string | null;
  model: string | null;
  usage: unknown;
};

/** Anything unexpected (an API error, a refusal, bad JSON, JSON that is not an object, an unknown class) makes
 *  the answer invalid. A valid answer's confidence is clamped to [0, 1]. */
export function readClassifierAnswer(response: ClassifierResponse): ClassifierAnswer {
  let answer: { class: string; confidence: number } | null = null;
  let problem: string | null = null;
  if (response.error)
    problem = `api: ${response.error.message ?? JSON.stringify(response.error)}`.slice(0, 300);
  else {
    const block = (response.content ?? []).find((b) => b.type === 'text');
    let parsed: unknown;
    try {
      parsed = JSON.parse(block?.text ?? '');
    } catch {
      problem = 'not JSON';
    }
    if (!problem) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) problem = 'not a JSON object';
      else {
        const { class: cls, confidence } = parsed as Record<string, unknown>;
        if (typeof cls !== 'string' || !REPLY_CLASSES.includes(cls)) problem = `unknown class ${cls}`;
        if (typeof confidence !== 'number') problem = 'missing confidence';
        if (!problem && typeof cls === 'string' && typeof confidence === 'number')
          answer = { class: cls, confidence };
      }
    }
  }
  return {
    valid: answer !== null,
    class: answer?.class ?? null,
    confidence: answer ? Math.max(0, Math.min(1, answer.confidence)) : 0,
    source: 'llm',
    problem,
    model: response.model ?? null,
    usage: response.usage ?? null,
  };
}
