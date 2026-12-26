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
// What the unit STICKER calls the model: our brand and the channel count, not the
// maker's name (owner's request 2026-12-26) — "Shelly Pro 4PM" → "Zimna 4 ערוצים",
// "Shelly Plus 1PM Mini" → "Zimna ערוץ אחד"; a name with no count → "Zimna". Sticker
// only: admin pages and the installer's own texts keep the real model name. The
// installer page does the same by hand in printSticker() (shellyOnboard.js) — keep
// in step. The line is printed in an RTL box: the Latin brand sits at the right, the
// count and the Hebrew word follow to its left, then the date.
export const stickerModelLabel = (name) => {
  const s = String(name || '');
  if (/^__\w+__$/.test(s)) return s; // the installer template's placeholder
  const m = / ([1-9])(PM)?( Mini)?$/.exec(s);
  return !m ? 'Zimna' : m[1] === '1' ? 'Zimna ערוץ אחד' : 'Zimna ' + m[1] + ' ערוצים';
};
export function shellyModelChannels(code) {
  const m = String(code || '').toUpperCase().match(/^S[NP0-9]SW-\d?(\d\d)[PX]/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 4 ? n : null;
}
