// Display formats shared by the console's panes: Australian phone numbers, AUD amounts, offsets from a run's
// start, and Melbourne wall-clock times (the demo business's zone).

export const auPhone = (e164: string | null | undefined): string => {
  if (!e164) return '';
  const m = /^\+61(4\d{2})(\d{3})(\d{3})$/.exec(e164);
  if (m) return `0${m[1]} ${m[2]} ${m[3]}`;
  const l = /^\+61([2378])(\d{4})(\d{4})$/.exec(e164);
  return l ? `(0${l[1]}) ${l[2]} ${l[3]}` : e164;
};

export const money = (cents: number | null | undefined): string => {
  if (cents === null || cents === undefined) return '–';
  const dollars = cents / 100;
  return new Intl.NumberFormat('en-AU', {
    style: 'currency',
    currency: 'AUD',
    maximumFractionDigits: Number.isInteger(dollars) ? 0 : 2,
  }).format(dollars);
};

export const offset = (atMs: number, baseMs: number): string => {
  const s = Math.max(0, (atMs - baseMs) / 1000);
  if (s < 60) return `+${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `+${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

export const melbourne = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Melbourne',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
});
export const melTime = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Melbourne',
  hour: 'numeric',
  minute: '2-digit',
});
export const melParts = (iso: string) => {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Melbourne',
    month: 'short',
    day: 'numeric',
  }).formatToParts(d);
  return {
    month: parts.find((p) => p.type === 'month')?.value ?? '',
    day: parts.find((p) => p.type === 'day')?.value ?? '',
  };
};
