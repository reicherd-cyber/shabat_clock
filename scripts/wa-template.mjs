// The WhatsApp message TEMPLATE for support notices to the superadmins.
//
// WhatsApp delivers a free-form message only within 24 hours of the recipient's
// last message to the line. A notice about a new ticket has to arrive whenever it
// happens, and outside that window Meta accepts only a template it has approved
// in advance. This script registers that template and reports whether Meta has
// approved it. The sending side is services/supportNotify.js (setting
// support.notify_template = the template's name, once it is APPROVED).
//
//   node scripts/wa-template.mjs            → show the template's status on Meta (read-only)
//   node scripts/wa-template.mjs --apply    → submit it to Meta for approval
//
// Reads WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID from .env (or from the file in
// DOTENV_CONFIG_PATH). Meta bills each template message sent (a "utility"
// conversation); a reply from the admin opens the free 24-hour window again.
import 'dotenv/config';
import { SUPPORT_TEMPLATE } from '../src/services/supportTemplate.js';

const V = process.env.WHATSAPP_API_VERSION || 'v21.0';
const TOKEN = process.env.WHATSAPP_TOKEN;
const PNID = process.env.WHATSAPP_PHONE_NUMBER_ID;
const GRAPH = `https://graph.facebook.com/${V}`;
if (!TOKEN || !PNID) { console.error('WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing in .env'); process.exit(1); }

async function call(method, path, json) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined, signal: AbortSignal.timeout(20_000),
  });
  const out = await res.json().catch(() => null);
  if (!res.ok || out?.error) throw new Error(`${method} ${path.split('?')[0]}: ${out?.error?.error_user_msg || out?.error?.message || `HTTP ${res.status}`}`);
  return out;
}

// The business account (WABA) that owns this phone number: WHATSAPP_WABA_ID, or
// found among the accounts the token may manage.
async function wabaId() {
  if (process.env.WHATSAPP_WABA_ID) return process.env.WHATSAPP_WABA_ID;
  const dbg = await call('GET', `debug_token?input_token=${encodeURIComponent(TOKEN)}`);
  const ids = (dbg.data?.granular_scopes || []).filter((s) => /whatsapp_business_management/.test(s.scope)).flatMap((s) => s.target_ids || []);
  for (const id of [...new Set(ids)]) {
    const nums = await call('GET', `${id}/phone_numbers?fields=id`).catch(() => ({ data: [] }));
    if ((nums.data || []).some((n) => String(n.id) === String(PNID))) return id;
  }
  throw new Error('could not find the WhatsApp business account of this number — set WHATSAPP_WABA_ID in .env');
}

const waba = await wabaId();
const existing = async () => (await call('GET', `${waba}/message_templates?name=${SUPPORT_TEMPLATE.name}&fields=name,language,status,category,rejected_reason`)).data || [];

if (process.argv.includes('--apply')) {
  const have = (await existing()).find((t) => t.language === SUPPORT_TEMPLATE.language);
  if (have) console.log(`already on Meta: ${have.name} (${have.language}) — ${have.status}`);
  else {
    const out = await call('POST', `${waba}/message_templates`, SUPPORT_TEMPLATE);
    console.log(`submitted: ${SUPPORT_TEMPLATE.name} — id ${out.id}, status ${out.status}, category ${out.category}`);
  }
}
const rows = await existing();
if (!rows.length) console.log(`${SUPPORT_TEMPLATE.name}: not on Meta yet (run with --apply to submit it)`);
for (const t of rows) console.log(`${t.name} (${t.language}): ${t.status} · ${t.category}${t.rejected_reason && t.rejected_reason !== 'NONE' ? ` · rejected: ${t.rejected_reason}` : ''}`);
if (rows.some((t) => t.status === 'APPROVED')) console.log(`→ approved. Turn it on: setting support.notify_template = ${SUPPORT_TEMPLATE.name}`);
