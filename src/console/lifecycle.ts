// What this process holds per workspace tenant, outside the database: the scenario run card, the phone's
// record of what the visitor sent, a pending free-chat reply watch and the open live feeds. When a tenant
// goes (replaced by a new run, swept on expiry, deleted after a warm-up run), all of it goes too.
import { awaitingTenants, cancelAwait } from './chat.js';
import { forgetTenant, phoneTenants } from './phone.js';
import { runTenants, stopRun } from './scenarios/runner.js';
import { existingTenants } from './sessions.js';
import { closeStreamsFor, streamTenants } from './streams.js';

/**
 * Drops everything this process keeps for these tenants. A workspace the visitor just replaced keeps its
 * feed until the browser drops it (the page swaps to the new workspace's feed itself); a swept one's feeds
 * are told the session ended and closed.
 */
export function forgetTenantState(tenantIds: Iterable<string>, opts: { closeFeeds?: boolean } = {}): void {
  const ids = [...tenantIds];
  for (const id of ids) {
    stopRun(id);
    cancelAwait(id);
    forgetTenant(id);
  }
  if (opts.closeFeeds !== false) closeStreamsFor(ids);
}

/** Every tenant this process holds state for. */
export const heldTenants = (): string[] => [
  ...new Set([...runTenants(), ...phoneTenants(), ...awaitingTenants(), ...streamTenants()]),
];

/** Drops state for tenants that no longer exist, whoever deleted them. Returns how many were dropped. */
export async function reconcileTenantState(): Promise<number> {
  const held = heldTenants();
  if (held.length === 0) return 0;
  const alive = await existingTenants(held);
  const gone = held.filter((id) => !alive.has(id));
  forgetTenantState(gone);
  return gone.length;
}
