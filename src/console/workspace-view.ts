// What the console renders for a session's workspace: the trace, the phone, the outcomes and the run card,
// read for the session's current tenant and assembled into the view the page templates take.
import { chatOutcome, chatRemaining, isAwaitingReply } from './chat.js';
import { eventsFor } from './feed.js';
import { outcomesFor } from './outcomes.js';
import { phoneThread } from './phone.js';
import { scenarioById, scenarios } from './scenarios/catalog.js';
import { demoNowFor, runFor } from './scenarios/runner.js';
import type { Session } from './sessions.js';
import { settings } from './settings.js';
import type { ChatView, WorkspaceView } from './views/page.js';
import { warmupStatus } from './warmup.js';

function chatView(session: Session): ChatView {
  return {
    enabled: settings.freeChat.enabled,
    remaining: chatRemaining(session),
    limit: settings.freeChat.messagesPerSession,
    awaiting: isAwaitingReply(session.tenantId),
    fallback: chatOutcome(session.tenantId) ?? (session.meta.chat_fallback || undefined),
    maxChars: settings.freeChat.maxChars,
  };
}

function focusPhone(session: Session): string | null {
  const run = runFor(session.tenantId);
  if (run) return run.scenario.customer_phone;
  if (session.meta.kind === 'scenario' && session.meta.scenario_id) {
    return scenarioById(session.meta.scenario_id)?.customer_phone ?? null;
  }
  return session.meta.chat_phone ?? null;
}

/** The instant the trace and phone times count from: the run start, or when the workspace was made. */
export const baseMs = (session: Session) =>
  runFor(session.tenantId)?.startedAt ?? session.createdAt.getTime();

export async function buildView(session: Session, notice?: string): Promise<WorkspaceView> {
  const phone = focusPhone(session);
  const [events, phoneItems, outcomes, demoNow] = await Promise.all([
    eventsFor(session.tenantId),
    phoneThread(session.tenantId, phone),
    outcomesFor(session.tenantId),
    demoNowFor(session.tenantId),
  ]);
  return {
    tenantId: session.tenantId,
    kind: session.meta.kind,
    baseMs: baseMs(session),
    run: runFor(session.tenantId),
    events,
    phoneItems,
    phone,
    outcomes,
    chat: chatView(session),
    notice,
    scenarios: scenarios(),
    demoNow,
    warmup: warmupStatus(),
  };
}

/** The phone pane on its own (GET /panes/phone). */
export async function phoneView(session: Session) {
  const phone = focusPhone(session);
  return {
    phoneItems: await phoneThread(session.tenantId, phone),
    phone,
    kind: session.meta.kind,
    baseMs: baseMs(session),
    chat: chatView(session),
    run: runFor(session.tenantId),
    demoNow: await demoNowFor(session.tenantId),
  };
}
