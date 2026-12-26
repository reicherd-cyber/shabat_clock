// Shelly model code → channel count. The code's 3-digit block ends with the
// relay count (SPSW-003XE16EU = Pro 3, SPSW-204PE16EU = Pro 4PM v3,
// SPSW-201XE15UL = Pro 1 — verified against relay_count of registered units).
// Family letter P = Pro, N = Plus, digit = generation (S3SW… = Gen3).
// Mirrors shellyModelInfo() in src/web/src/ui.jsx — keep the two in step.
// Shelly model code → display name ("Shelly Pro 4PM", "Shelly Gen3 1PM Mini"): the
// server-side twin of shellyModelInfo().name; '' when the code is not a switch.
export function shellyModelName(code) {
  const m = String(code || '').toUpperCase().match(/^S([NP0-9])SW-\d?(\d\d)([PX])E?(\d+)/);
  if (!m) return '';
  const family = m[1] === 'P' ? 'Pro' : m[1] === 'N' ? 'Plus' : `Gen${m[1]}`;
  return `Shelly ${family} ${Number(m[2])}${m[3] === 'P' ? 'PM' : ''}${m[4] === '8' ? ' Mini' : ''}`;
}
// What the unit STICKER calls the model: our brand, not the maker's (owner's request
// 2026-12-26) — "Shelly Pro 4PM" → "Zimna 4PM", "Shelly Pro 2" → "Zimna 2"; another
// family keeps its word ("Zimna Plus 1PM"); the generic word → "Zimna". Sticker only:
// admin pages and the installer's own texts keep the real model name. The installer
// page does the same by hand in printSticker() (shellyOnboard.js) — keep in step.
export const stickerModelLabel = (name) => String(name || '').replace(/^Shelly Pro /, 'Zimna ').replace(/^Shelly/, 'Zimna') || 'Zimna';
export function shellyModelChannels(code) {
  const m = String(code || '').toUpperCase().match(/^S[NP0-9]SW-\d?(\d\d)[PX]/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 4 ? n : null;
}
