// Browser script, served as /assets/console.js. htmx does the requests and the SSE swaps; this adds the
// live segment counter, phone-width tabs, auto-scrolling and the email dialog. No build step: the segment
// counter and the length rule are the same functions the server uses, serialised into the script.
import { chatFits, chatText, smsInfo } from '../gsm7.js';

/**
 * Where a trace row goes, given the ids of the rows already shown (in page order): dropped when it is shown
 * already, before the first row with a higher id, or at the end. The feed may send an event again after a
 * reconnect, and an event that committed late after a newer one (sse.ts). Serialised into the script.
 */
export function traceSlot(shown: number[], id: number): 'drop' | 'end' | number {
  if (shown.includes(id)) return 'drop';
  return shown.find((s) => s > id) ?? 'end';
}

export const CLIENT_JS = `(() => {
'use strict';
const smsInfo = ${smsInfo.toString()};
const chatText = ${chatText.toString()};
const chatFits = ${chatFits.toString()};
const traceSlot = ${traceSlot.toString()};
const $ = (sel, root = document) => root.querySelector(sel);

// ---- segment counter on the phone composer ----
function updateCounter() {
  const box = $('#chat-text');
  const out = $('#chat-counter');
  if (!box || !out) return;
  // Counted on the text as it will be sent, with the server's rule.
  const info = smsInfo(chatText(box.value));
  const fits = chatFits(info, Number(box.dataset.max || 306));
  const segs = info.segments;
  const per = info.encoding === 'GSM-7' ? (segs <= 1 ? 160 : 153) : (segs <= 1 ? 70 : 67);
  const used = segs <= 1 ? info.units : info.units - (segs - 1) * per;
  const cls = !fits ? 'over' : segs === 2 ? 'warn' : '';
  const why = info.offenders.length ? ' (' + info.offenders.slice(0, 3).join(' ') + ' forces UCS-2)' : '';
  out.querySelector('.left').innerHTML = '<span class="' + cls + '">' + used + '/' + per + ' · ' +
    (segs || 1) + ' segment' + (segs > 1 ? 's' : '') + '</span>';
  out.querySelector('.right').textContent = info.encoding + why;
  const send = $('#chat-send');
  if (send && send.dataset.allowed === 'true') send.disabled = segs === 0 || !fits;
}
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'chat-text') {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(e.target.scrollHeight, 110) + 'px';
    updateCounter();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.target && e.target.id === 'chat-text' && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    const send = $('#chat-send');
    if (send && !send.disabled) send.click();
  }
});

// ---- keep the phone and the trace scrolled to the newest item ----
function scrollThread() { const t = $('#thread'); if (t) t.scrollTop = t.scrollHeight; }
function traceNearBottom() { const t = $('#trace'); return !t || t.scrollHeight - t.scrollTop - t.clientHeight < 120; }

// ---- phone-width tabs ----
const TAB_KEY = 'bb-tab';
function setTab(tab) {
  document.body.dataset.tab = tab;
  document.querySelectorAll('.tabbar button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  if (tab === 'trace') { const c = $('#trace-count'); if (c) c.textContent = ''; }
  try { sessionStorage.setItem(TAB_KEY, tab); } catch (_) {}
  if (tab === 'phone') scrollThread();
}
document.addEventListener('click', (e) => {
  const tabBtn = e.target.closest && e.target.closest('.tabbar button');
  if (tabBtn) { setTab(tabBtn.dataset.tab); window.scrollTo({ top: 0 }); }
  const jump = e.target.closest && e.target.closest('[data-goto-tab]');
  if (jump) setTab(jump.dataset.gotoTab);
});

// ---- htmx hooks ----
let wasNear = true;
const rowId = (el) => Number(String(el.id || '').replace('ev-', ''));
// A trace row already shown is dropped, and a late one goes in id order rather than at the end (traceSlot).
function placeTraceRow(e) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(e.detail.data || '').trim();
  const row = tpl.content.firstElementChild;
  const trace = $('#trace');
  if (!row || !rowId(row) || !trace) return;
  const rows = [...trace.querySelectorAll('li.ev')];
  const slot = traceSlot(rows.map(rowId), rowId(row));
  if (slot === 'end') return;
  e.preventDefault();
  if (slot !== 'drop') rows.find((li) => rowId(li) === slot).before(row);
}
document.addEventListener('htmx:sseBeforeMessage', (e) => {
  wasNear = traceNearBottom();
  if (e.detail && e.detail.type === 'trace_html') placeTraceRow(e);
});
document.addEventListener('htmx:sseMessage', (e) => {
  const type = e.detail && e.detail.type;
  if (type === 'trace_html' && e.target && e.target.id === 'trace') {
    const empty = $('#trace-empty'); if (empty) empty.remove();
    const t = $('#trace'); if (t && wasNear) t.scrollTop = t.scrollHeight;
    if (document.body.dataset.tab !== 'trace' && window.matchMedia('(max-width: 860px)').matches) {
      const c = $('#trace-count'); if (c) c.textContent = String(Number(c.textContent || 0) + 1);
    }
  }
  if (type === 'workspace_changed') window.location.reload();
  // The server closed this tab's feed for good (a newer tab took over, or the session ended): stop here
  // instead of reconnecting.
  if (type === 'feed_closed' && e.detail && e.detail.target && e.detail.target.close) e.detail.target.close();
  if (type === 'run_html') syncPicker();
});

// The picker is rendered with the workspace; when the run card settles, its button stops saying "Running".
function syncPicker() {
  const pill = $('#run .pill');
  const go = $('.scn.active .go');
  if (pill && go && !pill.classList.contains('running')) go.textContent = 'Run again';
}
document.addEventListener('htmx:afterSwap', (e) => {
  const id = e.detail && e.detail.target && e.detail.target.id;
  if (id === 'screen' || id === 'workspace' || id === 'thread-wrap') { scrollThread(); updateCounter(); }
  if (id === 'workspace') {
    const t = $('#trace'); if (t) t.scrollTop = t.scrollHeight;
    if (window.matchMedia('(max-width: 860px)').matches) window.scrollTo({ top: 0 });
  }
  if (id === 'mail-dialog') { const d = $('#mail-dialog'); if (d && !d.open) d.showModal(); }
});
document.addEventListener('htmx:beforeRequest', (e) => {
  const elt = e.detail && e.detail.elt;
  if (elt && elt.classList && elt.classList.contains('scn') && window.matchMedia('(max-width: 860px)').matches) setTab('phone');
});
document.addEventListener('click', (e) => {
  const close = e.target.closest && e.target.closest('[data-close-dialog]');
  if (close) { const d = close.closest('dialog'); if (d) d.close(); }
});

// ---- demo clock in the phone header: keep it ticking between server refreshes ----
const clockDay = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', weekday: 'short', day: 'numeric', month: 'short' });
const clockTime = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', minute: '2-digit' });
function tickClock() {
  document.querySelectorAll('.demo-clock').forEach((el) => {
    const at = Number(el.dataset.demoAt) + (Date.now() - Number(el.dataset.renderedAt));
    if (!Number.isFinite(at)) return;
    const d = new Date(at);
    const day = el.querySelector('.day'); if (day) day.textContent = clockDay.format(d);
    const tm = el.querySelector('.tm'); if (tm) tm.textContent = clockTime.format(d);
  });
}
setInterval(tickClock, 15000);

let saved = 'phone';
try { saved = sessionStorage.getItem(TAB_KEY) || 'phone'; } catch (_) {}
setTab(saved);
scrollThread();
updateCounter();
const t = $('#trace'); if (t) t.scrollTop = t.scrollHeight;
})();
`;
