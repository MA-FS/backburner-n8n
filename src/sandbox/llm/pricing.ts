// USD per million tokens (input, output) for the models the workflows use. Used for the demo's daily cap
// and the per-booking cost report. Keep in step with the published price list.
const PRICES: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
};

export function costUsd(model: string, inputTokens: number, outputTokens: number): number {
  const [inp, out] = PRICES[model] ?? [4, 20]; // unknown model: price conservatively
  return (inputTokens * inp + outputTokens * out) / 1_000_000;
}
