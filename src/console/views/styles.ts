// Console stylesheet, served as /assets/console.css. Warm paper and ink, one ember accent, a colour per
// trace category. Light and dark follow the visitor's system setting.
export const CSS = `
:root {
  --bg: #f4f1ea; --surface: #fffdf8; --surface-2: #f3eee5; --surface-3: #e9e3d7;
  --ink: #1d1c19; --ink-2: #57534a; --ink-3: #8b8579; --line: #e2dccf; --line-2: #d3ccbd;
  --ember: #d4470c; --ember-ink: #fff; --ember-soft: #fbe6da;
  --gum: #237a55; --gum-soft: #dcefe4; --amber: #a86a12; --amber-soft: #f8ebcf;
  --red: #b8322a; --red-soft: #f7dfdb; --sky: #2a6896; --sky-soft: #dde9f3;
  --violet: #6a4cb5; --violet-soft: #e9e2f6; --teal: #1d7480; --teal-soft: #d9eef0;
  --bubble-in: #e9e5dc; --bubble-out: #d4470c; --bubble-out-ink: #fff;
  --bezel: #23211d; --shadow: 0 1px 2px rgb(40 30 10 / .06), 0 8px 24px -12px rgb(40 30 10 / .18);
  --radius: 14px; --font: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #12110f; --surface: #1b1a17; --surface-2: #23211d; --surface-3: #2d2a25;
    --ink: #f1ede5; --ink-2: #bcb5a8; --ink-3: #888174; --line: #302d27; --line-2: #3d3931;
    --ember: #ff6b2c; --ember-ink: #1b0d05; --ember-soft: #3a2014;
    --gum: #5cc495; --gum-soft: #17301f; --amber: #e0a94a; --amber-soft: #352812;
    --red: #f07b70; --red-soft: #3a1b18; --sky: #7ab6e2; --sky-soft: #172a39;
    --violet: #a993ec; --violet-soft: #261f3b; --teal: #6cc8d3; --teal-soft: #14302f;
    --bubble-in: #2b2924; --bubble-out: #e85a1c; --bubble-out-ink: #fff;
    --bezel: #050504; --shadow: 0 1px 2px rgb(0 0 0 / .4), 0 10px 28px -12px rgb(0 0 0 / .6);
    color-scheme: dark;
  }
  .device { box-shadow: 0 0 0 1px var(--line-2), var(--shadow); }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 var(--font); }
a { color: inherit; }
button, input, textarea { font: inherit; color: inherit; }
code, .mono { font-family: var(--mono); font-size: .86em; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* ---- top bar ---- */
.topbar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 14px;
  padding: 10px clamp(16px, 3vw, 28px); background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: saturate(1.4) blur(10px); border-bottom: 1px solid var(--line); }
.brand { display: flex; align-items: center; gap: 10px; text-decoration: none; }
.brand-mark { width: 30px; height: 30px; border-radius: 9px; background: var(--ember); display: grid; place-items: center; flex: none; }
.brand-mark svg { width: 18px; height: 18px; }
.brand-name { font-weight: 700; letter-spacing: -.01em; font-size: 17px; }
.brand-tag { color: var(--ink-3); font-size: 13px; padding-left: 12px; border-left: 1px solid var(--line-2); }
.topbar nav { margin-left: auto; display: flex; gap: 4px; }
.topbar nav a { text-decoration: none; color: var(--ink-2); font-size: 14px; padding: 6px 10px; border-radius: 8px; }
.topbar nav a:hover { background: var(--surface-2); color: var(--ink); }

.intro { max-width: 1480px; margin: 0 auto; padding: 18px clamp(16px, 3vw, 28px) 4px; display: flex; gap: 24px; align-items: baseline; flex-wrap: wrap; }
.intro h1 { margin: 0; font-size: clamp(20px, 2.4vw, 26px); letter-spacing: -.02em; line-height: 1.2; font-weight: 700; }
.intro h1 em { font-style: normal; color: var(--ember); }
.intro p { margin: 0; color: var(--ink-2); max-width: 72ch; font-size: 14px; }

/* ---- workspace grid ---- */
.workspace { max-width: 1480px; margin: 0 auto; padding: 14px clamp(16px, 3vw, 28px) 32px;
  display: grid; gap: 18px; grid-template-columns: minmax(330px, 380px) minmax(0, 1fr) minmax(320px, 390px);
  grid-template-areas: "phone trace outcomes"; align-items: start; }
.pane { min-width: 0; }
.pane-phone { grid-area: phone; display: flex; flex-direction: column; }
.pane-trace { grid-area: trace; }
.pane-outcomes { grid-area: outcomes; position: sticky; top: 70px; max-height: calc(100dvh - 86px); overflow: auto; scrollbar-width: thin; }
.pane-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 2px 2px 10px; }
.eyebrow { font-size: 11.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3); }
.pane-head .hint { font-size: 12.5px; color: var(--ink-3); }

@media (max-width: 1220px) {
  .workspace { grid-template-columns: minmax(320px, 370px) minmax(0, 1fr); grid-template-rows: min-content 1fr; grid-template-areas: "phone trace" "phone outcomes"; }
  .pane-outcomes { position: static; max-height: none; overflow: visible; }
}

.card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); }
.card + .card { margin-top: 14px; }
.card-pad { padding: 14px 16px; }
.card h3 { margin: 0 0 8px; font-size: 13px; font-weight: 650; color: var(--ink-2); display: flex; align-items: center; gap: 8px; }
.card h3 .badge { margin-left: auto; }

/* ---- phone ---- */
.device { margin: 0 auto; width: 100%; max-width: 360px; background: var(--bezel); border-radius: 40px; padding: 10px; box-shadow: var(--shadow); }
.screen { background: var(--surface); border-radius: 31px; overflow: hidden; display: flex; flex-direction: column; height: min(590px, 66dvh); min-height: 440px; }
.screen-top { padding: 12px 16px 10px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--line); background: var(--surface-2); }
.avatar { width: 34px; height: 34px; border-radius: 50%; background: var(--ember); color: var(--ember-ink); display: grid; place-items: center; font-weight: 700; font-size: 13px; flex: none; }
.screen-top .who { min-width: 0; }
.screen-top .who b { display: block; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.screen-top .who span { font-size: 12px; color: var(--ink-3); }
.screen-top .as { margin-left: auto; text-align: right; font-size: 11px; color: var(--ink-3); line-height: 1.25; }
.statusbar { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 9px 22px 3px; background: var(--surface-2); font-size: 11.5px; color: var(--ink-3); font-variant-numeric: tabular-nums; }
.statusbar b { color: var(--ink); font-size: 12.5px; font-weight: 650; }
.statusbar .lbl { text-transform: uppercase; letter-spacing: .07em; font-size: 10px; }
.statusbar + .screen-top { padding-top: 6px; }
.composer-off { display: grid; gap: 4px; font-size: 12.5px; color: var(--ink-2); line-height: 1.4; padding: 10px 14px 12px; }
.composer-off .mode { justify-self: start; font-size: 10.5px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase;
  color: var(--ember); background: color-mix(in srgb, var(--ember) 12%, transparent); border-radius: 999px; padding: 2px 9px; }
.thread { flex: 1; overflow-y: auto; padding: 14px 12px 8px; display: flex; flex-direction: column; gap: 6px; scrollbar-width: thin; }
.bubble { max-width: 82%; padding: 8px 12px; border-radius: 18px; font-size: 14.5px; line-height: 1.38; white-space: pre-wrap; overflow-wrap: anywhere; }
.bubble.in { align-self: flex-end; background: var(--bubble-out); color: var(--bubble-out-ink); border-bottom-right-radius: 6px; }
.bubble.out { align-self: flex-start; background: var(--bubble-in); border-bottom-left-radius: 6px; }
.bubble-meta { font-size: 10.5px; color: var(--ink-3); margin: -2px 6px 4px; }
.bubble-meta.in { align-self: flex-end; }
.bubble-meta.out { align-self: flex-start; }
.sys { align-self: center; font-size: 12px; color: var(--ink-2); background: var(--surface-2); border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; margin: 4px 0; display: flex; align-items: center; gap: 6px; }
.sys svg { width: 13px; height: 13px; }
.typing { align-self: flex-start; background: var(--bubble-in); border-radius: 18px; padding: 11px 14px; display: flex; gap: 4px; }
.typing i { width: 6px; height: 6px; border-radius: 50%; background: var(--ink-3); animation: blink 1.2s infinite; }
.typing i:nth-child(2) { animation-delay: .2s; } .typing i:nth-child(3) { animation-delay: .4s; }
@keyframes blink { 0%, 80%, 100% { opacity: .25; } 40% { opacity: 1; } }
.empty-phone { margin: auto; text-align: center; color: var(--ink-3); font-size: 13.5px; padding: 0 22px; }
.empty-phone b { display: block; color: var(--ink); font-size: 15px; margin-bottom: 4px; }
.notice { margin: 6px 4px; padding: 9px 12px; border-radius: 12px; font-size: 12.5px; background: var(--amber-soft); color: var(--ink); border: 1px solid color-mix(in srgb, var(--amber) 35%, transparent); }
.notice b { color: var(--amber); }
.composer { border-top: 1px solid var(--line); padding: 8px 10px 10px; background: var(--surface); }
.composer form { display: flex; gap: 8px; align-items: flex-end; }
.composer textarea { flex: 1; resize: none; border: 1px solid var(--line-2); background: var(--surface-2); border-radius: 18px; padding: 8px 14px; min-height: 38px; max-height: 110px; line-height: 1.35; font-size: 15px; outline: none; }
.composer textarea:focus { border-color: var(--ember); background: var(--surface); }
.send { width: 38px; height: 38px; border-radius: 50%; border: 0; background: var(--ember); color: var(--ember-ink); display: grid; place-items: center; cursor: pointer; flex: none; }
.send:disabled { background: var(--surface-3); color: var(--ink-3); cursor: not-allowed; }
.send svg { width: 18px; height: 18px; }
.counter { display: flex; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--ink-3); padding: 5px 6px 0; font-variant-numeric: tabular-nums; }
.counter .warn { color: var(--amber); } .counter .over { color: var(--red); font-weight: 600; }

/* ---- scenario picker ---- */
.picker { margin-top: 16px; }
.picker-list { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.scn { width: 100%; text-align: left; display: grid; grid-template-columns: 30px 1fr auto; gap: 2px 10px; align-items: center;
  padding: 10px 12px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; cursor: pointer; transition: border-color .15s, transform .15s, box-shadow .15s; }
.scn:hover { border-color: var(--line-2); box-shadow: var(--shadow); }
.scn:active { transform: translateY(1px); }
.scn .n { grid-row: span 2; width: 30px; height: 30px; border-radius: 9px; display: grid; place-items: center; background: var(--surface-2); font-weight: 700; font-size: 13px; color: var(--ink-2); }
.scn .t { font-weight: 620; font-size: 14px; }
.scn .p { grid-column: 2 / 4; font-size: 12.5px; color: var(--ink-2); line-height: 1.35; }
.scn .go { font-size: 12px; color: var(--ember); font-weight: 600; white-space: nowrap; }
.scn:disabled { cursor: not-allowed; opacity: .55; box-shadow: none; transform: none; }
.scn:disabled .go { color: var(--ink-3); }
.feed-note:empty { display: none; }
.feed-note { grid-column: 1 / -1; padding: 10px 14px; border-radius: var(--radius); border: 1px solid var(--line-2); background: var(--surface-2); font-size: 13px; }
.warming { display: grid; gap: 4px; padding: 12px 14px; margin-bottom: 10px; border-radius: var(--radius); border: 1px solid var(--ember); background: color-mix(in srgb, var(--ember-soft) 55%, var(--surface)); font-size: 13px; line-height: 1.4; }
.warming b { font-size: 14px; }
.warming .progress { margin-top: 6px; }
.scn.active { border-color: var(--ember); background: color-mix(in srgb, var(--ember-soft) 55%, var(--surface)); }
.scn.active .n { background: var(--ember); color: var(--ember-ink); }
.scn.hero .n { background: var(--ember-soft); color: var(--ember); }
.htmx-request .scn, .scn.htmx-request { opacity: .6; cursor: progress; }

/* ---- run card ---- */
.run-head { display: flex; align-items: flex-start; gap: 12px; }
.run-head h2 { margin: 0; font-size: 17px; letter-spacing: -.01em; line-height: 1.25; }
.run-head p { margin: 4px 0 0; color: var(--ink-2); font-size: 13.5px; }
.pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 650; padding: 3px 10px; border-radius: 999px; white-space: nowrap; }
.pill.running { background: var(--sky-soft); color: var(--sky); }
.pill.passed { background: var(--gum-soft); color: var(--gum); }
.pill.failed { background: var(--red-soft); color: var(--red); }
.pill.partial, .pill.stopped { background: var(--amber-soft); color: var(--amber); }
.pill.running::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; animation: blink 1.2s infinite; }
.run-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 22px; margin-top: 14px; }
@media (max-width: 760px) { .run-cols { grid-template-columns: 1fr; } }
.run-cols h4 { margin: 0 0 6px; font-size: 11.5px; letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3); font-weight: 650; }
.checks, .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; }
.checks li, .steps li { display: grid; grid-template-columns: 18px 1fr auto; gap: 8px; align-items: start; font-size: 13px; }
.run-error { margin: 0 0 12px; color: var(--red); font-size: 13px; }
.checks .sub, .steps .sub { display: block; color: var(--ink-3); font-size: 11.5px; margin-top: 1px; overflow-wrap: anywhere; }
.checks .when, .steps .when { color: var(--ink-3); font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mark { width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; font-size: 11px; font-weight: 800; margin-top: 1px; }
.mark.passed, .mark.sent { background: var(--gum); color: #fff; }
.mark.failed, .mark.skipped { background: var(--red); color: #fff; }
.mark.unavailable { background: var(--amber-soft); color: var(--amber); border: 1px solid color-mix(in srgb, var(--amber) 40%, transparent); }
.mark.pending, .mark.waiting { border: 1.5px solid var(--line-2); }
.mark.running { border: 2px solid var(--sky); border-top-color: transparent; animation: spin .8s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.progress { height: 3px; background: var(--surface-3); border-radius: 3px; margin-top: 12px; overflow: hidden; }
.progress span { display: block; height: 100%; background: var(--ember); transition: width .4s; }

/* ---- trace ---- */
.trace-card { margin-top: 14px; }
.trace-top { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--line); }
.trace-top h3 { margin: 0; }
.legend { margin-left: auto; display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 11.5px; color: var(--ink-3); }
.legend span { display: inline-flex; align-items: center; gap: 5px; }
.trace { list-style: none; margin: 0; padding: 4px 0; max-height: 64dvh; overflow-y: auto; scrollbar-width: thin; }
.ev { display: grid; grid-template-columns: 58px 12px 1fr; gap: 0 10px; padding: 8px 16px; border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent); animation: arrive .35s ease-out; }
.ev:last-child { border-bottom: 0; }
@keyframes arrive { from { background: var(--ember-soft); } to { background: transparent; } }
.ev time { font-size: 11.5px; color: var(--ink-3); font-variant-numeric: tabular-nums; padding-top: 2px; text-align: right; }
.dot { width: 10px; height: 10px; border-radius: 50%; margin-top: 5px; background: var(--ink-3); box-shadow: 0 0 0 3px var(--surface); }
.c-delivery { --c: var(--sky); } .c-agent { --c: var(--violet); } .c-guard { --c: var(--amber); } .c-send { --c: var(--ember); }
.c-outcome { --c: var(--gum); } .c-campaign { --c: var(--teal); } .c-failure { --c: var(--red); } .c-demo { --c: var(--ink-3); }
.ev .dot, .legend .dot { background: var(--c); }
.legend .dot { margin: 0; width: 8px; height: 8px; box-shadow: none; }
.ev .what { min-width: 0; font-size: 13.5px; }
.ev .what b { font-weight: 640; }
.ev .what .sum { color: var(--ink-2); overflow-wrap: anywhere; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.chip { font-family: var(--mono); font-size: 11px; color: var(--ink-2); background: var(--surface-2); border: 1px solid var(--line); border-radius: 6px; padding: 1px 6px; text-decoration: none; white-space: nowrap; }
a.chip:hover { border-color: var(--ember); color: var(--ember); }
.ev details { margin-top: 4px; }
.ev summary { font-size: 11.5px; color: var(--ink-3); cursor: pointer; list-style: none; display: inline; }
.ev summary::-webkit-details-marker { display: none; }
.ev summary::before { content: "▸ "; } .ev details[open] summary::before { content: "▾ "; }
.ev pre { margin: 6px 0 0; font: 11.5px/1.45 var(--mono); background: var(--surface-2); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; overflow-x: auto; max-height: 240px; }
.trace-empty { padding: 34px 20px; text-align: center; color: var(--ink-3); font-size: 13.5px; }
.trace-empty b { display: block; color: var(--ink); font-size: 15px; margin-bottom: 4px; }

/* ---- outcomes ---- */
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1px; background: var(--line); border-radius: 12px; overflow: hidden; border: 1px solid var(--line); }
.stat { background: var(--surface); padding: 10px 12px; min-width: 0; }
.stat .v { font-size: 19px; font-weight: 700; letter-spacing: -.02em; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.stat .k { font-size: 11.5px; color: var(--ink-3); margin-top: 1px; }
.stat .v.dim { color: var(--ink-3); font-weight: 500; }
.opp-name { font-weight: 650; font-size: 15px; }
.opp-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12.5px; color: var(--ink-2); margin-top: 4px; }
.stages { display: flex; gap: 4px; margin-top: 10px; }
.stages span { flex: 1; text-align: center; font-size: 11px; font-weight: 600; padding: 5px 0; border-radius: 6px; background: var(--surface-2); color: var(--ink-3); }
.stages span.done { background: var(--gum-soft); color: var(--gum); }
.stages span.now { background: var(--gum); color: #fff; }
.badge { font-size: 11px; font-weight: 650; padding: 2px 8px; border-radius: 999px; background: var(--surface-2); color: var(--ink-2); border: 1px solid var(--line); }
.rows { list-style: none; margin: 0; padding: 0; }
.rows li { display: flex; gap: 10px; align-items: baseline; padding: 7px 0; border-top: 1px solid var(--line); font-size: 13px; }
.rows li:first-child { border-top: 0; }
.rows .k { font-family: var(--mono); font-size: 11.5px; color: var(--ink-2); flex: none; }
.rows .d { color: var(--ink-2); min-width: 0; overflow-wrap: anywhere; }
.rows time { margin-left: auto; color: var(--ink-3); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.k-opt_out, .k-suppression_applied, .k-touch_cancelled, .k-send_blocked { color: var(--amber) !important; }
.k-emergency_escalation { color: var(--red) !important; }
.inc { border-color: color-mix(in srgb, var(--red) 40%, var(--line)); }
.inc h3 { color: var(--red); }
.slot { display: flex; align-items: center; gap: 12px; }
.cal { width: 44px; border-radius: 8px; overflow: hidden; border: 1px solid var(--line); text-align: center; flex: none; background: var(--surface); }
.cal .m { background: var(--ember); color: var(--ember-ink); font-size: 10px; font-weight: 700; text-transform: uppercase; padding: 1px 0; }
.cal .d { font-size: 18px; font-weight: 700; padding: 2px 0; }
.mail { width: 100%; text-align: left; background: none; border: 0; padding: 8px 0; border-top: 1px solid var(--line); cursor: pointer; display: block; }
.mail:first-of-type { border-top: 0; }
.mail b { display: block; font-size: 13.5px; } .mail span { display: block; font-size: 12px; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.outcomes-empty { padding: 26px 18px; text-align: center; color: var(--ink-3); font-size: 13.5px; }
.outcomes-empty b { display: block; color: var(--ink); font-size: 15px; margin-bottom: 4px; }
dialog { border: 1px solid var(--line); border-radius: 16px; background: var(--surface); color: var(--ink); padding: 0; width: min(620px, calc(100vw - 32px)); box-shadow: var(--shadow); }
dialog::backdrop { background: rgb(10 8 5 / .45); }
.mail-head { padding: 14px 18px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--ink-2); }
.mail-head b { display: block; color: var(--ink); font-size: 16px; margin-bottom: 4px; }
.mail-body { padding: 16px 18px; white-space: pre-wrap; font-size: 14px; max-height: 60dvh; overflow: auto; }
.mail-foot { padding: 10px 18px 14px; text-align: right; }
.btn { border: 1px solid var(--line-2); background: var(--surface-2); border-radius: 10px; padding: 7px 14px; cursor: pointer; font-size: 13.5px; font-weight: 600; text-decoration: none; display: inline-block; }
.btn svg { width: 15px; height: 15px; vertical-align: -2px; }
.btn.primary { background: var(--ember); border-color: var(--ember); color: var(--ember-ink); }

.foot { max-width: 1480px; margin: 0 auto; padding: 6px clamp(16px, 3vw, 28px) 40px; color: var(--ink-3); font-size: 12.5px; }
.foot a { color: var(--ink-2); }

/* ---- phone-width layout: one pane at a time, tabs at the bottom ---- */
.tabbar { display: none; }
@media (max-width: 860px) {
  body { padding-bottom: calc(64px + env(safe-area-inset-bottom)); }
  .brand-tag { display: none; }
  .intro { padding-top: 12px; }
  .intro p { font-size: 13.5px; }
  .workspace { grid-template-columns: minmax(0, 1fr); grid-template-areas: "only"; padding-top: 10px; }
  .pane { grid-area: only; position: static !important; max-height: none !important; overflow: visible !important; }
  body[data-tab="phone"] .pane:not(.pane-phone), body[data-tab="trace"] .pane:not(.pane-trace),
  body[data-tab="outcomes"] .pane:not(.pane-outcomes) { display: none; }
  .screen { height: min(560px, calc(100dvh - 250px)); min-height: 380px; }
  .trace { max-height: none; }
  .is-idle .picker { order: -1; margin: 0 0 18px; }
  body:has(.workspace:not(.is-idle)) .intro { display: none; }
  .ev { grid-template-columns: 46px 10px 1fr; padding: 8px 12px; gap: 0 8px; }
  .legend { display: none; }
  .tabbar { display: grid; grid-template-columns: repeat(3, 1fr); position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;
    background: color-mix(in srgb, var(--surface) 92%, transparent); backdrop-filter: blur(12px); border-top: 1px solid var(--line);
    padding: 6px 8px calc(6px + env(safe-area-inset-bottom)); }
  .tabbar button { background: none; border: 0; padding: 6px 0; display: grid; justify-items: center; gap: 2px; font-size: 11.5px; font-weight: 600; color: var(--ink-3); cursor: pointer; position: relative; }
  .tabbar svg { width: 22px; height: 22px; }
  .tabbar button[aria-selected="true"] { color: var(--ember); }
  .tabbar .count { position: absolute; top: 2px; left: calc(50% + 6px); min-width: 18px; height: 18px; border-radius: 9px; background: var(--ember); color: var(--ember-ink); font-size: 10.5px; display: grid; place-items: center; padding: 0 5px; }
  .tabbar .count:empty { display: none; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }

/* ---- workflow viewer page ---- */
.wf-layout { max-width: 1480px; margin: 0 auto; padding: 18px clamp(16px, 3vw, 28px) 40px; display: grid; grid-template-columns: 300px minmax(0, 1fr); gap: 18px; align-items: start; }
@media (max-width: 860px) { .wf-layout { grid-template-columns: minmax(0, 1fr); } .wf-main { order: -1; } }
.wf-nav { padding: 8px; }
.wf-nav h4 { margin: 10px 8px 4px; font-size: 11.5px; letter-spacing: .08em; text-transform: uppercase; color: var(--ink-3); }
.wf-nav a { display: block; padding: 7px 10px; border-radius: 8px; text-decoration: none; font-size: 13px; }
.wf-nav a code { font-size: 12px; }
.wf-nav a span { display: block; color: var(--ink-3); font-size: 11.5px; }
.wf-nav a:hover { background: var(--surface-2); }
.wf-nav a.on { background: var(--ember-soft); }
.wf-main h1 { margin: 0 0 4px; font-size: 20px; font-family: var(--mono); letter-spacing: -.01em; }
.wf-main p { margin: 0 0 12px; color: var(--ink-2); }
.wf-canvas { border-radius: var(--radius); overflow: hidden; border: 1px solid var(--line); background: var(--surface); }
.wf-canvas n8n-demo { display: block; --n8n-workflow-min-height: min(620px, 70dvh); --n8n-iframe-border-radius: 0; --n8n-color-primary-h: 18; --n8n-color-primary-s: 88%; --n8n-color-primary-l: 44%; }
.wf-actions { display: flex; gap: 8px; flex-wrap: wrap; margin: 12px 0; }
.busy { width: min(560px, calc(100% - 32px)); margin: 12vh auto; padding: 28px; text-align: center; }
.busy h1 { font-size: 22px; margin: 0 0 8px; }
.busy p { color: var(--ink-2); }
.busy p:has(.btn) { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
`;
