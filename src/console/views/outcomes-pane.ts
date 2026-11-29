// What the business sees: the opportunity through its stages, bookings, tasks and notes, the job, the
// numbers that matter, incidents and the send ledger, plus the email viewer.
import type { Outcomes } from '../outcomes.js';
import { melbourne, melParts, melTime, money, offset } from './format.js';
import { html, type Raw, raw, when } from './html.js';

const STAGES = ['new', 'qualified', 'booked', 'won'];
const LEDGER_TEXT: Record<string, string> = {
  consent_recorded: 'consent recorded',
  opt_out: 'opt-out',
  suppression_applied: 'suppressed',
  send: 'sent',
  send_blocked: 'blocked',
  send_held: 'held',
  touch_cancelled: 'touch cancelled',
  llm_call: 'model call',
  emergency_escalation: 'emergency escalation',
  handoff: 'handoff',
  review_request: 'review request',
};

export function outcomesPane(o: Outcomes, baseMs: number): Raw {
  const r = o.roi;
  const anything =
    o.opportunity ||
    o.bookings.length ||
    o.job ||
    o.ledger.length ||
    o.incidents.length ||
    o.emails.length ||
    r.smsSent ||
    r.enrolled;
  const stat = (v: string | number, k: string, dim = false) =>
    html`<div class="stat"><div class="v${dim ? ' dim' : ''}">${v}</div><div class="k">${k}</div></div>`;
  return html`<div class="card card-pad">
    <h3>Results this run</h3>
    <div class="stats">
      ${stat(r.firstReplySeconds !== null ? `${r.firstReplySeconds.toFixed(1)} s` : '–', 'first reply', r.firstReplySeconds === null)}
      ${stat(r.booked, r.booked === 1 ? 'job booked' : 'jobs booked', r.booked === 0)}
      ${stat(money(r.invoicedCents || null), 'invoiced', !r.invoicedCents)}
      ${r.enrolled ? stat(`${r.replied}/${r.enrolled}`, 'quotes replied') : stat(r.smsSent, r.smsSent === 1 ? 'SMS sent' : 'SMS sent', r.smsSent === 0)}
      ${r.enrolled ? stat(money(r.reopenedCents || null), 'pipeline reopened', !r.reopenedCents) : stat(r.segments, 'segments', r.segments === 0)}
      ${stat(r.spendCents ? money(Math.round(r.spendCents)) : '–', 'carrier + model', !r.spendCents)}
    </div>
  </div>
  ${when(
    o.incidents.length,
    () => html`<div class="card card-pad inc"><h3>Incidents<span class="badge">${o.incidents.length}</span></h3>
    <ul class="rows">${o.incidents.map(
      (i) =>
        html`<li><span class="k">${i.class}</span><span class="d">${i.message}<br><span class="chip">${i.workflow_id}</span>${when(i.execution_id, () => html` <span class="chip">exec ${i.execution_id ?? ''}</span>`)}</span><time>${offset(new Date(i.at).getTime(), baseMs)}</time></li>`,
    )}</ul></div>`,
  )}
  ${when(o.opportunity, () => opportunityCard(o))}
  ${when(
    o.job,
    () => html`<div class="card card-pad"><h3>ServiceM8 job<span class="badge">ServiceM8</span></h3>
    <div class="opp-name">${String(o.job?.payload.job_number ?? o.job?.payload.generated_job_id ?? 'Job')} · ${String(o.job?.payload.status ?? 'Completed')}</div>
    <div class="opp-meta"><span>${o.job?.summary ?? ''}</span>${when(
      o.job?.payload.invoice_cents ?? o.job?.payload.invoiced_cents,
      () =>
        html`<span>invoiced ${money(Number(o.job?.payload.invoice_cents ?? o.job?.payload.invoiced_cents))}</span>`,
    )}</div></div>`,
  )}
  ${when(
    o.emails.length,
    () => html`<div class="card card-pad"><h3>Email<span class="badge">Mailpit</span></h3>
    ${o.emails.map(
      (m) =>
        html`<button class="mail" hx-get="/emails/${m.id}" hx-target="#mail-dialog" hx-swap="innerHTML"><b>${m.subject}</b><span>to ${m.to} · ${m.snippet}</span></button>`,
    )}</div>`,
  )}
  ${when(
    o.ledger.length,
    () => html`<div class="card card-pad"><h3>Compliance ledger<span class="badge">append-only</span></h3>
    <ul class="rows">${o.ledger.map(
      (l) =>
        html`<li><span class="k k-${l.kind}">${LEDGER_TEXT[l.kind] ?? l.kind}</span><span class="d">${[l.channel, l.reason, l.segments ? `${l.segments} seg` : '', l.cost_cents ? `${(l.cost_cents).toFixed(2)}¢` : ''].filter(Boolean).join(' · ')}</span><time>${offset(new Date(l.at).getTime(), baseMs)}</time></li>`,
    )}</ul></div>`,
  )}
  ${when(!anything, () => html`<div class="card outcomes-empty"><b>Outcomes land here</b>The opportunity in GoHighLevel, the booked slot, the ServiceM8 job, emails, incidents and every compliance decision, as the workflows record them.</div>`)}`;
}

function opportunityCard(o: Outcomes): Raw {
  const opp = o.opportunity;
  if (!opp) return raw('');
  const idx = STAGES.indexOf(opp.stage);
  const crmName = opp.crm === 'hubspot' ? 'HubSpot' : 'GoHighLevel';
  return html`<div class="card card-pad"><h3>Opportunity<span class="badge">${crmName}</span></h3>
  <div class="opp-name">${opp.name}</div>
  <div class="opp-meta">${when(opp.valueCents !== null, () => html`<span>${money(opp.valueCents)}</span>`)}${when(opp.owner, () => html`<span>owner ${opp.owner ?? ''}</span>`)}${when(opp.externalId, () => html`<span class="mono">${opp.externalId ?? ''}</span>`)}</div>
  <div class="stages">${STAGES.map((s, i) => html`<span class="${i < idx ? 'done' : i === idx ? 'now' : ''}">${s}</span>`)}</div>
  ${when(
    o.bookings.length,
    () =>
      html`<div style="margin-top:12px">${o.bookings.map((b) => {
        const p = melParts(b.slot_start);
        return html`<div class="slot"><div class="cal"><div class="m">${p.month}</div><div class="d">${p.day}</div></div>
      <div><b>${melbourne.format(new Date(b.slot_start))}–${melTime.format(new Date(b.slot_end))}</b><br><span style="font-size:12px;color:var(--ink-3)">${b.status} · ${b.calendar_id}</span></div></div>`;
      })}</div>`,
  )}
  ${when(
    o.tasks.length || o.notes.length,
    () => html`<ul class="rows" style="margin-top:10px">
    ${o.tasks.map((t) => html`<li><span class="k">task</span><span class="d">${t.summary}</span></li>`)}
    ${o.notes.map((n) => html`<li><span class="k">note</span><span class="d">${n.summary}</span></li>`)}
  </ul>`,
  )}
</div>`;
}

export function emailDialog(m: { subject: string; from: string; to: string; at: string; text: string }): Raw {
  return html`<div class="mail-head"><b>${m.subject}</b>${when(m.from, () => html`From ${m.from}<br>`)}To ${m.to}</div>
  <div class="mail-body">${m.text}</div>
  <div class="mail-foot"><button class="btn" data-close-dialog>Close</button></div>`;
}
