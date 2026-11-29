// Which requests hybrid mode may send to the live model. A live call needs explicit free-chat provenance: the
// console registered the conversation (llm_free_chat) when a visitor started a free chat. A scenario
// conversation, an unregistered one, or one whose tenant header names anything but a chat workspace is only
// ever replayed. Requests without a tenant header are judged on the conversation alone.
import { pool } from '../../lib/db.js';
import type { ReplayKey } from './replay-key.js';

export type ProvenanceSources = {
  /** Workspace kind for a tenant id ('chat', 'scenario', ...), or null when unknown. */
  tenantKind: (tenantId: string) => Promise<string | null>;
  /** Whether the console registered this conversation hash as a free chat (the only live traffic in hybrid). */
  freeChat: (conversationHash: string) => Promise<boolean>;
};

/** True when the console registered this conversation as a visitor's free chat and it has not expired. */
export async function freeChatFromDb(conversationHash: string): Promise<boolean> {
  const { rows } = await pool.query(
    'SELECT 1 FROM llm_free_chat WHERE conversation_hash = $1 AND expires_at > now()',
    [conversationHash],
  );
  return rows.length > 0;
}

/** A tenant's workspace kind (tenants.meta.kind), for telling free chat from scenario runs. */
export async function tenantKindFromDb(tenantId: string): Promise<string | null> {
  const { rows } = await pool.query<{ kind: string | null }>(
    `SELECT meta->>'kind' AS kind FROM tenants WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows[0]?.kind ?? null;
}

const KIND_TTL_MS = 30_000;
const KIND_CACHE_SIZE = 500;

/**
 * The replay-only test for one gateway: resolves true when the request may only be replayed. Tenant kinds
 * are cached for 30 s. A source that fails counts as no provenance.
 */
export function replayOnlyTest(sources: ProvenanceSources) {
  const kindCache = new Map<string, { kind: string | null; at: number }>();
  const kindOf = async (tenant: string): Promise<string | null> => {
    const hit = kindCache.get(tenant);
    if (hit && Date.now() - hit.at < KIND_TTL_MS) return hit.kind;
    const kind = await sources.tenantKind(tenant).catch(() => null);
    kindCache.set(tenant, { kind, at: Date.now() });
    if (kindCache.size > KIND_CACHE_SIZE) kindCache.delete(kindCache.keys().next().value as string);
    return kind;
  };
  return async (key: ReplayKey, tenant: string | undefined, scenarioConversations: Set<string>) => {
    if (scenarioConversations.has(key.conversation)) return true;
    if (!(await sources.freeChat(key.conversation).catch(() => false))) return true;
    if (!tenant) return false;
    return (await kindOf(tenant)) !== 'chat';
  };
}
