// The customer's phone pane: the demo clock, the SMS thread with segment counts, and the free-chat composer.
import { smsInfo } from '../gsm7.js';
import type { PhoneItem } from '../phone.js';
import { auPhone, melTime, offset } from './format.js';
import { html, type Raw, raw, when } from './html.js';
import { icons } from './icons.js';
import type { ChatView, WorkspaceView } from './page.js';

const BUSINESS = { name: 'Stringybark Plumbing & Gas', initials: 'SP', number: '+61491570006' };

const FALLBACK_TEXT: Record<string, string> = {
  session_limit: 'Demo limit reached: this session’s free messages are used up.',
  daily_cap: 'Demo limit reached for today: the live model’s daily budget is spent.',
  numbers_in_use: 'Every demo phone number is in use by other visitors right now.',
  client_numbers: 'Your network already has the most demo chats open at once.',
  no_reply: 'Sam didn’t reply in time (demo limit or a slow model).',
  opted_out:
    'You opted out, so Sam won’t text this number again. The workflow caught the opt-out and recorded it before any model saw the message; the trace shows each step.',
  suppressed:
    'This number opted out, so Sam won’t text it. The message went to the on-call person instead; the trace shows the hand-off.',
  no_reply_needed: 'Sam didn’t reply to that one, on purpose: the trace shows which rule ended the turn.',
  send_failed: 'That message could not reach the workflows.',
};

/** Outcomes the workflow chose (no reply is the right answer), shown without the demo-limit prompt. */
const DELIBERATE = new Set(['opted_out', 'suppressed', 'no_reply_needed']);

const demoDay = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Melbourne',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
});

/**
 * Business time in this workspace. Every visitor runs on the same fixed demo clock (the moment the replayed
 * conversations were recorded), so "tomorrow" and the offered slots make sense on any real day. The browser
 * keeps it ticking between refreshes (data-demo-at + data-rendered-at).
 */
function demoClock(iso: string): Raw {
  const d = new Date(iso);
  return html`<div class="statusbar demo-clock" data-demo-at="${String(d.getTime())}" data-rendered-at="${String(Date.now())}"
    title="Demo time in Melbourne. Every visitor's copy runs on this clock so the recorded conversations line up.">
    <b class="tm">${melTime.format(d)}</b><span><span class="lbl">demo time</span> · <span class="day">${demoDay.format(d)}</span></span></div>`;
}

export function phoneScreen(
  v: Pick<WorkspaceView, 'phoneItems' | 'phone' | 'kind' | 'baseMs' | 'chat' | 'notice' | 'run' | 'demoNow'>,
): Raw {
  const items = v.phoneItems;
  const lastIn = [...items].reverse().find((i) => i.direction === 'in');
  const lastOut = [...items].reverse().find((i) => i.direction === 'out');
  const typing =
    v.chat.awaiting ||
    (v.run?.status === 'running' && lastIn && (!lastOut || lastOut.at < lastIn.at) && lastIn.kind === 'sms');
  const fallback = v.chat.fallback ? FALLBACK_TEXT[v.chat.fallback] : undefined;
  const deliberate = v.chat.fallback !== undefined && DELIBERATE.has(v.chat.fallback);
  return html`${demoClock(v.demoNow)}<div class="screen-top">
    <div class="avatar">${BUSINESS.initials}</div>
    <div class="who"><b>${BUSINESS.name}</b><span>${auPhone(BUSINESS.number)} · Sam (automated)</span></div>
  </div>
  <div class="thread" id="thread">
    ${items.length === 0 ? phoneEmpty(v) : items.map((i) => bubble(i, v.baseMs))}
    ${when(typing, () => html`<div class="typing" aria-label="Sam is typing"><i></i><i></i><i></i></div>`)}
    ${when(v.notice, () => html`<div class="notice">${v.notice ?? ''}</div>`)}
    ${when(deliberate, () => html`<div class="notice">${fallback ?? ''}</div>`)}
    ${when(
      fallback && !deliberate,
      () => html`<div class="notice"><b>${fallback ?? ''}</b> The eight scenarios below replay the same workflows for free.
      <button class="btn" style="margin-top:6px" hx-post="/scenarios/s1-missed-call-booking/run" hx-target="#workspace" hx-swap="outerHTML">Run the missed-call scenario</button></div>`,
    )}
  </div>
  ${composer(v.chat)}`;
}

function phoneEmpty(v: Pick<WorkspaceView, 'kind' | 'chat'>): Raw {
  if (v.kind === 'chat')
    return html`<div class="empty-phone"><b>Text Sam</b>You are a customer of Stringybark. Ask for a plumber, a quote or a time.</div>`;
  if (v.kind === 'scenario') return html`<div class="empty-phone"><b>Waiting for the first step…</b></div>`;
  return html`<div class="empty-phone"><b>This is the customer’s phone.</b>Pick a scenario to watch it play out${
    v.chat.enabled ? raw(', or type here to text Sam yourself') : ''
  }.</div>`;
}

function bubble(i: PhoneItem, baseMs: number): Raw {
  if (i.kind === 'call')
    return html`<div class="sys">${icons.missed}Missed call to ${BUSINESS.name} · ${offset(i.at, baseMs)}</div>`;
  if (i.kind === 'voice')
    return html`<div class="sys">${icons.voice}Call answered by the voice agent · ${offset(i.at, baseMs)}</div>`;
  const dir = i.direction;
  const info = i.segments ? { segments: i.segments, encoding: i.encoding ?? 'GSM-7' } : smsInfo(i.body);
  const meta =
    dir === 'out'
      ? `Sam · ${info.segments} segment${info.segments === 1 ? '' : 's'} · ${info.encoding} · ${offset(i.at, baseMs)}`
      : offset(i.at, baseMs);
  return html`<div class="bubble ${dir}">${i.body}</div><div class="bubble-meta ${dir}">${meta}</div>`;
}

function composer(chat: ChatView): Raw {
  if (!chat.enabled)
    return html`<div class="composer composer-off" role="note">
  <span class="mode">Replay mode</span>
  <span>Sam’s replies here were recorded from the live model, so every scenario runs the real workflows at no model cost. Texting Sam yourself is switched off on this copy.</span>
</div>`;
  const allowed = chat.enabled && chat.remaining > 0;
  const placeholder =
    chat.remaining > 0 ? `Text Sam as a customer (${chat.remaining} left)…` : 'Free messages used up';
  return html`<div class="composer">
  <form hx-post="/chat" hx-target="#screen" hx-swap="innerHTML" hx-disabled-elt="#chat-send">
    <label class="sr-only" for="chat-text">Message to Sam</label>
    <textarea id="chat-text" name="text" rows="1" maxlength="${chat.maxChars + 40}" data-max="${chat.maxChars}"
      placeholder="${placeholder}" autocomplete="off" enterkeyhint="send"></textarea>
    <button class="send" id="chat-send" type="submit" aria-label="Send" data-allowed="${String(allowed)}" disabled>${icons.send}</button>
  </form>
  <div class="counter" id="chat-counter" aria-live="polite"><span class="left">0/160 · 1 segment</span><span class="right">GSM-7</span></div>
</div>`;
}
