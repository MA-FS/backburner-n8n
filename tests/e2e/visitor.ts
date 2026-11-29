// A browser-like visitor of the demo console: keeps the session cookie, clicks scenario buttons the way the
// page does (htmx POST with HX-Request), sends free-chat texts, reads the run card as JSON and listens to the
// trace stream.
import { fetchResending } from '../support/stack.js';

export type CheckRow = {
  index: number;
  kind: string;
  label: string;
  status: 'pending' | 'passed' | 'failed' | 'unavailable';
  at_ms?: number;
  /** A state check: the start of the latest look that saw it false before it was seen true. */
  last_false_ms?: number;
  note?: string;
};
export type StepRow = { index: number; label: string; status: string; http?: number; error?: string };
export type RunCard = {
  scenario_id: string;
  status: 'running' | 'passed' | 'failed' | 'partial' | 'stopped';
  started_at: string;
  duration_ms: number | null;
  error: string | null;
  steps: StepRow[];
  checks: CheckRow[];
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Visitor {
  cookie = '';
  constructor(readonly base: string) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.base}${path}`;
    const req = (): RequestInit => ({
      ...init,
      headers: {
        ...Object.fromEntries(new Headers(init.headers)),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      redirect: 'manual',
    });
    // A GET is sent once more if it lands on a closed keep-alive socket. A POST is not: it may have started a run.
    const res = (init.method ?? 'GET') === 'GET' ? await fetchResending(url, req) : await fetch(url, req());
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0] ?? '';
    return res;
  }

  async open(): Promise<void> {
    const res = await this.request('/');
    if (res.status !== 200) throw new Error(`console page: HTTP ${res.status}`);
    await res.text();
  }

  async click(scenarioId: string): Promise<string> {
    const res = await this.request(`/scenarios/${scenarioId}/run`, {
      method: 'POST',
      headers: { 'hx-request': 'true' },
    });
    const html = await res.text();
    if (res.status !== 200) throw new Error(`run ${scenarioId}: HTTP ${res.status} ${html.slice(0, 200)}`);
    return /sse-connect="\/events\/stream\?w=([a-z0-9-]+)/.exec(html)?.[1] ?? '';
  }

  async text(body: string): Promise<number> {
    const res = await this.request('/chat', {
      method: 'POST',
      headers: { 'hx-request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: body }).toString(),
    });
    await res.text();
    return res.status;
  }

  async current(): Promise<{ tenant_id: string; run: RunCard | null }> {
    const res = await this.request('/runs/current.json');
    return (await res.json()) as { tenant_id: string; run: RunCard | null };
  }

  async phone(): Promise<string> {
    return (await this.request('/panes/phone')).text();
  }

  /** Collects `trace` events from the SSE stream for `ms` milliseconds, each once (as the page shows them). */
  async collect(tenant: string, ms: number): Promise<{ tenant_id: string; type: string }[]> {
    const ctrl = new AbortController();
    const res = await this.request(`/events/stream?w=${tenant}&after=0`, { signal: ctrl.signal });
    const reader = res.body?.getReader();
    const events: { tenant_id: string; type: string }[] = [];
    const seen = new Set<number>();
    const timer = setTimeout(() => ctrl.abort(), ms);
    let buf = '';
    try {
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.startsWith('event: trace\n')) {
            const data = block
              .split('\n')
              .filter((l) => l.startsWith('data: '))
              .map((l) => l.slice(6))
              .join('\n');
            const event = JSON.parse(data) as { event_id: number; tenant_id: string; type: string };
            if (!seen.has(event.event_id)) events.push(event);
            seen.add(event.event_id);
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {
      // aborted
    } finally {
      clearTimeout(timer);
    }
    return events;
  }

  /** Waits until the run card leaves `running`. */
  async finish(timeoutMs = 180_000): Promise<RunCard> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const { run } = await this.current();
      if (run && run.status !== 'running') return run;
      await sleep(1000);
    }
    throw new Error('scenario run did not finish in time');
  }
}

export function describeRun(run: RunCard): string {
  const lines = [`${run.scenario_id}: ${run.status} (${Math.round((run.duration_ms ?? 0) / 1000)} s)`];
  if (run.error) lines.push(`  could not run: ${run.error}`);
  for (const s of run.steps)
    if (s.status !== 'sent')
      lines.push(`  step ${s.index + 1} ${s.status} ${s.http ?? ''} ${s.error ?? ''} ${s.label}`);
  for (const c of run.checks)
    lines.push(
      `  [${c.status === 'passed' ? 'x' : c.status === 'failed' ? '!' : '?'}] ${c.label}${c.at_ms !== undefined ? ` @${(c.at_ms / 1000).toFixed(1)}s` : ''}${c.note ? ` (${c.note})` : ''}`,
    );
  return lines.join('\n');
}
