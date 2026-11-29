// Replay recordings for the sandbox LLM gateway (src/sandbox/llm). One JSON file per model call under
// fixtures/llm/<scenario_id>/. The key format is produced by replayKeyFor() in src/sandbox/llm/replay-key.ts:
//   <prompt_version>/<sha256(normalised first customer message)[0:12]>/t<user_turn>/s<step>
import { z } from 'zod';

export const ReplayKey = z.string().regex(/^[A-Za-z0-9@._-]+\/[0-9a-f]{12}\/t[0-9]+\/s[0-9]+$/);

export const AnthropicContentBlock = z.looseObject({ type: z.string() });

export const Recording = z.object({
  key: ReplayKey,
  scenario_id: z.string().optional(),
  description: z.string().optional(),
  /** A Messages API response body without `id` and `model` (the gateway fills those in). */
  response: z.looseObject({
    type: z.literal('message'),
    role: z.literal('assistant'),
    content: z.array(AnthropicContentBlock),
    stop_reason: z.enum(['end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'refusal', 'pause_turn']),
    usage: z.looseObject({ input_tokens: z.number().int(), output_tokens: z.number().int() }),
  }),
});
export type Recording = z.infer<typeof Recording>;
