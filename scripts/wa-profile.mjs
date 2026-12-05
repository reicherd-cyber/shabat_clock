// The WhatsApp business line's public face on Meta — profile picture (logo + slogan),
// "about" line, description, website — and the one tappable opening line an empty chat
// shows ("ice breaker"). Tapping that line sends it as the customer's first message;
// the bot answers it as a greeting (src/whatsapp/parse.js GREET), so set it only once
// that bot code is running on the server the WhatsApp webhook points at.
//
//   node scripts/wa-profile.mjs            → show what is set on Meta now (read-only)
//   node scripts/wa-profile.mjs --apply    → set everything below on the LIVE number
//
// Reads WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID (and WHATSAPP_APP_ID for the picture
// upload) from .env. Customers see every one of these — run --apply only when asked.
import 'dotenv/config';
import fs from 'node:fs';

const PICTURE = new URL('../zimna-logo/whatsapp-profile.png', import.meta.url);
const ABOUT = 'זימנא · פיקוד חשמל חכם למהדרין';
const DESCRIPTION = 'זימנא — פיקוד חשמל חכם למהדרין. שליטה בשעון השבת ובמכשירי הבית בטלפון, באתר ובוואטסאפ.';
const WEBSITES = ['https://zimna.co.il'];
const OPENING_LINES = ['ברוך הבא לזימנא']; // up to 4, 80 characters each, no emojis

const V = process.env.WHATSAPP_API_VERSION || 'v21.0';
const TOKEN = process.env.WHATSAPP_TOKEN;
const PNID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const APP_ID = process.env.WHATSAPP_APP_ID;
const GRAPH = `https://graph.facebook.com/${V}`;
if (!TOKEN || !PNID) { console.error('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing in .env'); process.exit(1); }

async function call(method, path, { json, body, headers = {} } = {}) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || out?.error) throw new Error(`${method} ${path.split('?')[0]}: ${out?.error?.message || `HTTP ${res.status}`}`);
  return out;
}

async function show(title) {
  const num = await call('GET', `${PNID}?fields=display_phone_number,verified_name,conversational_automation`);
  const prof = (await call('GET', `${PNID}/whatsapp_business_profile?fields=about,description,websites,profile_picture_url`)).data?.[0] || {};
  console.log(`── ${title} ──`);
  console.log('number      :', num.display_phone_number, `(${num.verified_name})`);
  console.log('picture     :', prof.profile_picture_url ? 'set' : 'none');
  console.log('about       :', prof.about || '—');
  console.log('description :', prof.description || '—');
  console.log('websites    :', (prof.websites || []).join(', ') || '—');
  console.log('opening line:', (num.conversational_automation?.prompts || []).join(' | ') || '—');
}

// Meta's resumable upload → the handle the profile call takes for a picture.
async function uploadPicture() {
  if (!APP_ID) throw new Error('WHATSAPP_APP_ID missing in .env (the Meta app id — needed to upload the picture)');
  const file = fs.readFileSync(PICTURE);
  const session = await call('POST', `${APP_ID}/uploads?file_length=${file.length}&file_type=image/png&file_name=whatsapp-profile.png`);
  const res = await fetch(`${GRAPH}/${session.id}`, { method: 'POST', headers: { Authorization: `OAuth ${TOKEN}`, file_offset: '0' }, body: file });
  const out = await res.json().catch(() => null);
  if (!out?.h) throw new Error(`picture upload: ${out?.error?.message || `HTTP ${res.status}`}`);
  return out.h;
}

await show('on Meta now');
if (!process.argv.includes('--apply')) {
  console.log('\nRead-only. Would set → about, description, website, picture (zimna-logo/whatsapp-profile.png), opening line:', OPENING_LINES.join(' | '));
  console.log('Run with --apply to set them on the live number.');
  process.exit(0);
}

for (const l of OPENING_LINES) if (l.length > 80) throw new Error(`opening line over 80 characters: ${l}`);
const handle = await uploadPicture();
await call('POST', `${PNID}/whatsapp_business_profile`, { json: { messaging_product: 'whatsapp', about: ABOUT, description: DESCRIPTION, websites: WEBSITES, profile_picture_handle: handle } });
console.log('\nprofile set.');
await call('POST', `${PNID}/conversational_automation`, { json: { prompts: OPENING_LINES } });
console.log('opening line set.');
await show('on Meta after');
