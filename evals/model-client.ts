// Model access for the eval: live calls to the Messages API, or replay from evals/recordings.
//
// A recording holds every call a case made, keyed by turn, step and kind, with a hash of the exact request
// bytes. Replay looks a call up by its key and refuses it when the request hash differs, so a changed
// prompt, tool or case fails as stale instead of silently reusing an old answer. The hash is taken over
// JSON.stringify(body), so request property order is part of what is recorded.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { costUsd } from '../src/sandbox/llm/pricing.js';

export type CallKind = 'agent' | 'rewrite';
export type CallKey = { turn: number; step: number; kind: CallKind };

/** The parts of a Messages API response the harness reads; recordings keep the whole response. */
export type ContentBlock = { type: string; [key: string]: unknown };
export type ModelResponse = {
  content: ContentBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
  [key: string]: unknown;
};

export type CallRecord = CallKey & {
  request_sha: string;
  latency_ms: number;
  response: ModelResponse;
};
type Recording = { case_id: string; model: string; recorded_at: string; calls: CallRecord[] };

export type ModelClient = {
  call(model: string, caseId: string, key: CallKey, body: Record<string, unknown>): Promise<CallRecord>;
  spentUsd(): number;
  /** Called once a case has run; the live client writes the case's recording here. */
  finishCase(model: string, caseId: string): void;
};

/** Thrown when replay cannot reproduce a call. Never caught as a model error: it fails the run. */
export class StaleRecording extends Error {}

export const RECORDINGS_DIR = join(import.meta.dirname, 'recordings');
const recordingPath = (model: string, caseId: string) => join(RECORDINGS_DIR, model, `${caseId}.json`);
const requestSha = (body: unknown) =>
  createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);

export function replayClient(): ModelClient {
  const cache = new Map<string, Recording>();
  const load = (model: string, caseId: string): Recording => {
    const path = recordingPath(model, caseId);
    let rec = cache.get(path);
    if (!rec) {
      if (!existsSync(path)) throw new StaleRecording(`no recording for ${model}/${caseId}`);
      rec = JSON.parse(readFileSync(path, 'utf8')) as Recording;
      cache.set(path, rec);
    }
    return rec;
  };
  return {
    async call(model, caseId, key, body) {
      const rec = load(model, caseId).calls.find(
        (x) => x.turn === key.turn && x.step === key.step && x.kind === key.kind,
      );
      if (!rec)
        throw new StaleRecording(
          `${model}/${caseId}: no recorded ${key.kind} call t${key.turn}/s${key.step}`,
        );
      if (rec.request_sha !== requestSha(body))
        throw new StaleRecording(
          `${model}/${caseId}: request for t${key.turn}/s${key.step} changed since recording`,
        );
      return rec;
    },
    spentUsd: () => 0,
    finishCase: () => {},
  };
}

const RETRYABLE = [429, 500, 502, 503, 529];

/** Calls the Messages API, retrying overloads, and records each case's calls once it finishes. Refuses new
 *  calls once the estimated spend reaches `maxUsd`. */
export function liveClient(apiKey: string, maxUsd: number): ModelClient {
  let spent = 0;
  const pending = new Map<string, CallRecord[]>();
  return {
    async call(model, caseId, key, body) {
      if (spent >= maxUsd) throw new Error(`spend cap reached (US$${spent.toFixed(4)} >= ${maxUsd})`);
      let lastError = '';
      for (let attempt = 0; attempt < 3; attempt++) {
        const started = Date.now();
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        const json = (await res.json()) as ModelResponse & { id?: string };
        if (res.ok) {
          spent += costUsd(model, json.usage?.input_tokens ?? 0, json.usage?.output_tokens ?? 0);
          const { id: _id, ...response } = json;
          const rec: CallRecord = {
            ...key,
            request_sha: requestSha(body),
            latency_ms: Date.now() - started,
            response,
          };
          const pendingKey = `${model}/${caseId}`;
          pending.set(pendingKey, [...(pending.get(pendingKey) ?? []), rec]);
          return rec;
        }
        lastError = `${res.status} ${JSON.stringify(json).slice(0, 300)}`;
        if (!RETRYABLE.includes(res.status)) break;
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      }
      throw new Error(`Messages API error for ${model}/${caseId}: ${lastError}`);
    },
    spentUsd: () => spent,
    finishCase(model, caseId) {
      const pendingKey = `${model}/${caseId}`;
      const calls = pending.get(pendingKey) ?? [];
      mkdirSync(join(RECORDINGS_DIR, model), { recursive: true });
      const rec: Recording = { case_id: caseId, model, recorded_at: new Date().toISOString(), calls };
      writeFileSync(recordingPath(model, caseId), `${JSON.stringify(rec, null, 2)}\n`);
      pending.delete(pendingKey);
    },
  };
}
