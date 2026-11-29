// Replay keys for recorded Messages API responses.
//
// A recording is found by (prompt_version, conversation, user_turn, step), all derived from the request
// body, so the n8n workflows need no special headers and the same request shape works against the real API:
//   prompt_version  first `prompt_version: <id>` line of the system prompt ('unversioned' if absent)
//   conversation    conversationHash(first customer message), see lib/conversation.ts
//   user_turn       number of customer (non tool_result) user messages so far, 1-based
//   step            tool round-trips since that customer message (0 = first model call of the turn)
// Changing wording elsewhere in the prompt does not invalidate recordings; bumping prompt_version does.
import { conversationHash } from '../../lib/conversation.js';

type Block = { type?: string; text?: string };
type Message = { role?: string; content?: string | Block[] };
export type MessagesBody = { system?: string | Block[]; messages?: Message[]; model?: string };

export type ReplayKey = {
  prompt_version: string;
  conversation: string;
  user_turn: number;
  step: number;
  key: string;
};

const textOf = (content: string | Block[] | undefined): string =>
  typeof content === 'string'
    ? content
    : (content ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');

const isToolResultOnly = (m: Message): boolean =>
  Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b.type === 'tool_result');

export function promptVersionOf(system: MessagesBody['system']): string {
  const match = /^\s*prompt_version:\s*(\S+)/m.exec(textOf(system));
  return match?.[1] ?? 'unversioned';
}

export function replayKeyFor(body: MessagesBody): ReplayKey {
  const messages = body.messages ?? [];
  const customerIdx = messages.flatMap((m, i) => (m.role === 'user' && !isToolResultOnly(m) ? [i] : []));
  const firstIdx = customerIdx[0];
  const lastIdx = customerIdx.at(-1);
  const first = firstIdx === undefined ? '' : textOf(messages[firstIdx]?.content);
  const step =
    lastIdx === undefined
      ? 0
      : messages.slice(lastIdx + 1).filter((m) => m.role === 'user' && isToolResultOnly(m)).length;
  const prompt_version = promptVersionOf(body.system);
  const conversation = conversationHash(first);
  const user_turn = customerIdx.length;
  return {
    prompt_version,
    conversation,
    user_turn,
    step,
    key: `${prompt_version}/${conversation}/t${user_turn}/s${step}`,
  };
}
