// Australian phone number normalisation. Everything is stored and compared in E.164.

/** '0491 570 006', '+61 491 570 006', '61491570006', '(03) 5550 1234' -> '+61491570006' / '+61355501234'. */
export function toE164Au(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = String(input).trim();
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (trimmed.startsWith('+')) return /^[1-9][0-9]{6,14}$/.test(digits) ? `+${digits}` : null;
  if (/^61[2-478][0-9]{8}$/.test(digits)) return `+${digits}`;
  if (/^0[2-478][0-9]{8}$/.test(digits)) return `+61${digits.slice(1)}`;
  return null;
}
