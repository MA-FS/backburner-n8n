// Prompt packs (prompts/<pack>@<n>.md) and the variables they are rendered with. Pure functions with no
// imports: synced into the "Build system prompt" Code node of workflows/sub-agent-turn.json and used as-is
// by the eval harness, so the model sees the same prompt in both places.
//
// A pack file is Markdown split into named templates by `<!-- template: <name> -->` lines. Placeholders are
// `{{name}}`; unknown placeholders render as an empty string. The system template's first line is
// `prompt_version: <pack>` (the replay key), which renderPack() enforces.

export type Pack = Record<string, string>;

export function parsePack(source: string): Pack {
  const pack: Pack = {};
  let current: string | null = null;
  let lines: string[] = [];
  const flush = () => {
    if (current) pack[current] = lines.join('\n').trim();
  };
  for (const line of String(source).split('\n')) {
    const m = /^<!--\s*template:\s*([a-z0-9_]+)\s*-->\s*$/.exec(line.trim());
    if (m) {
      flush();
      current = m[1] as string;
      lines = [];
    } else if (current) {
      lines.push(line);
    }
  }
  flush();
  return pack;
}

export function render(template: string, vars: Record<string, unknown>): string {
  return String(template ?? '')
    .replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/g, (_, key: string) => {
      const v = vars[key];
      return v === undefined || v === null ? '' : String(v);
    })
    .replace(/\n{3,}/g, '\n\n');
}

export function renderPack(pack: Pack, name: string, vars: Record<string, unknown>, version: string): string {
  const template = pack[name];
  if (template === undefined) throw new Error(`prompt pack ${version} has no "${name}" template`);
  const text = render(template, vars).trim();
  if (name === 'system' && !text.startsWith(`prompt_version: ${version}`)) {
    throw new Error(`system prompt for ${version} must start with "prompt_version: ${version}"`);
  }
  return text;
}

// ---------------------------------------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------------------------------------

type Window = { days: string[]; start: string; end: string };
type ClientConfigLike = {
  display_name: string;
  agent_name: string;
  sender_name: string;
  vertical: string;
  timezone: string;
  hours?: { business?: Window; conversational?: Window };
  service_area?: { suburbs?: string[]; postcodes?: string[] };
  price_book?: Array<{ label: string; price_cents: number; from?: boolean }>;
  on_call?: { name?: string };
};

export type PromptContext = {
  trigger: 'inbound' | 'missed_call' | 'lead_form' | 'reactivation_interested';
  origin?: string | null;
  first_name?: string | null;
  fields?: Record<string, unknown> | null;
  stage?: string | null;
  /** ISO timestamp for "today" (the harness pins it; n8n passes $now). */
  now: string;
  /** Free-text extra context, e.g. the quote a reactivation reply refers to. */
  note?: string | null;
};

const DAY_LABEL: Record<string, string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};
const ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export function clock(hhmm: string): string {
  const [h, m] = String(hhmm).split(':').map(Number);
  const hour = Number(h ?? 0);
  const suffix = hour >= 12 ? 'pm' : 'am';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return m ? `${h12}:${String(m).padStart(2, '0')}${suffix}` : `${h12}${suffix}`;
}

export function describeWindow(w: Window | undefined): string {
  if (!w) return 'not set';
  const days = [...w.days].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const idx = days.map((d) => ORDER.indexOf(d));
  const contiguous = idx.every((v, i) => i === 0 || v === (idx[i - 1] as number) + 1);
  const label =
    contiguous && days.length > 2
      ? `${DAY_LABEL[days[0] as string]}-${DAY_LABEL[days.at(-1) as string]}`
      : days.map((d) => DAY_LABEL[d]).join(', ');
  return `${label} ${clock(w.start)}-${clock(w.end)}`;
}

export function money(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

export function describeNow(iso: string, timeZone: string): string {
  const d = new Date(iso);
  return new Intl.DateTimeFormat('en-AU', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d);
}

export function isoDateIn(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date(iso))
    .slice(0, 10);
  return parts;
}

const TRIGGER_CONTEXT: Record<PromptContext['trigger'], string> = {
  inbound: 'The customer texted the business number.',
  missed_call:
    'The customer called and nobody could answer, so we texted them back. They are replying to that text.',
  lead_form:
    'The customer filled in the enquiry form on the website and ticked the box to be contacted by SMS. Their form message is below. This is your first text to them, so start by saying who you are (the automated assistant for the business) and end this first reply with "Reply STOP to opt out".',
  reactivation_interested:
    'The customer is replying with interest to our follow-up text about an earlier quote or a service that is due.',
};

export function promptVars(cfg: ClientConfigLike, ctx: PromptContext): Record<string, string> {
  const city = String(cfg.timezone).split('/')[1]?.replace(/_/g, ' ') ?? '';
  const known = Object.entries(ctx.fields ?? {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(', ');
  const origin =
    ctx.origin === 'missed_call' && ctx.trigger === 'inbound'
      ? TRIGGER_CONTEXT.missed_call
      : TRIGGER_CONTEXT[ctx.trigger];
  const lines = [
    origin,
    ctx.first_name ? `Their first name is ${ctx.first_name}.` : 'We do not know their name.',
    known ? `Already known: ${known}.` : 'Nothing is known about the job yet.',
    ctx.stage === 'offering_slots' ? 'You have already offered appointment times.' : '',
    ctx.stage === 'booked' ? 'A booking is already confirmed for this customer.' : '',
    ctx.note ?? '',
  ].filter(Boolean);
  return {
    agent_name: cfg.agent_name,
    display_name: cfg.display_name,
    vertical: cfg.vertical,
    sender_name: cfg.sender_name,
    city,
    timezone: cfg.timezone,
    today: describeNow(ctx.now, cfg.timezone),
    today_date: isoDateIn(ctx.now, cfg.timezone),
    business_hours: describeWindow(cfg.hours?.business),
    suburbs: (cfg.service_area?.suburbs ?? []).join(', '),
    postcodes: (cfg.service_area?.postcodes ?? []).join(', '),
    price_list: (cfg.price_book ?? [])
      .map((p) => `- ${p.label}: ${p.from ? 'from ' : ''}${money(p.price_cents)} incl. GST`)
      .join('\n'),
    on_call_name: cfg.on_call?.name ?? 'our on-call team',
    first_name: ctx.first_name ?? '',
    context: lines.join('\n'),
  };
}
