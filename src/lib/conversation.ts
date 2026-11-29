// The id a customer conversation is known by in both the console and the LLM gateway: the first 12 hex
// characters of sha256 over the conversation's first customer message, lowercased with whitespace collapsed.
// The console registers a visitor's free chat under it (llm_free_chat); the gateway derives it from every
// Messages API request to pick a recording and to check that conversation's free-chat provenance.
import { createHash } from 'node:crypto';

const normalise = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

export const conversationHash = (firstMessage: string): string =>
  createHash('sha256').update(normalise(firstMessage), 'utf8').digest('hex').slice(0, 12);
