// Inline SVG icons (stroke style, currentColor), so the page has no icon font or image requests.
import { raw } from './html.js';

const svg = (body: string, extra = '') =>
  raw(
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${extra}>${body}</svg>`,
  );

export const icons = {
  flame: raw(
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#fff" d="M12.6 2.2c.4 3-1.3 4.6-2.9 6.3C8.2 10.1 6.5 11.9 6.5 15a5.5 5.5 0 0 0 11 0c0-2.3-1-3.9-2-5.1-.2 1.3-.8 2.3-1.9 2.8.6-3.6-.2-7.6-1-10.5Z"/></svg>',
  ),
  phone: svg('<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>'),
  trace: svg('<path d="M4 6h16M4 12h10M4 18h13"/><circle cx="19" cy="12" r="1.6"/>'),
  outcomes: svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  send: svg('<path d="M5 12h13M13 6l6 6-6 6"/>'),
  missed: svg(
    '<path d="M3 5l6 6M9 5v6H3"/><path d="M21 16.5v2.3a2 2 0 0 1-2.2 2A17 17 0 0 1 3.2 5.2 2 2 0 0 1 5.2 3h2.3l1.2 4-2 1.5a13 13 0 0 0 6.6 6.6l1.5-2 4 1.2Z"/>',
  ),
  voice: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  github: svg(
    '<path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12 12 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/>',
  ),
  canvas: svg(
    '<rect x="3" y="4" width="6" height="5" rx="1.5"/><rect x="15" y="4" width="6" height="5" rx="1.5"/><rect x="9" y="15" width="6" height="5" rx="1.5"/><path d="M9 6.5h6M6 9v3.5h6V15M18 9v3.5h-6"/>',
  ),
};
