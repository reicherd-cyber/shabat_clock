// A WhatsApp message to the superadmins for every incoming support request
// (owner's request, 2026-12-14): a new ticket from the site, a voice message or a
// hang-up on the phone line, a WhatsApp ticket — and a customer's reply on an
// existing ticket. Until now a ticket only lit the badge in the admin menu.
//
// Who is told: every active superadmin with a phone on file, except the one the
// ticket came from. How: WhatsApp when it can arrive (the admin wrote to the line
// in the last 24 hours — outside that window WhatsApp accepts a message and drops
// it), otherwise the admin's email; see reminderChannels in secretaryPersonal.js.
// Switch: setting support.notify_whatsapp ('1' on, '0' off).
//
// Never throws and is never awaited by the caller: a ticket is saved whether or
// not anybody could be told about it.
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { getSetting } from './settings.js';
import { normalizePhone } from './phone.js';
import { reminderChannels } from './secretaryPersonal.js';

const SOURCE_HE = { web: 'מהאתר', phone: 'מהטלפון', whatsapp: 'מוואטסאפ' };
const TOPIC_HE = {
  device_offline: 'מכשיר מנותק', schedule: 'תזמון', login: 'התחברות', phone: 'מענה קולי', app: 'שימוש באפליקציה', other: 'אחר',
  order: 'מתעניין בהזמנה', order_status: 'הזמנה בתהליך', feature: 'בקשה לשיפור', agent: 'נציג', info: 'מידע', service_other: 'שירות — אחר', service: 'שירות',
};
const short = (v, n) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

// The message for one ticket (`reply` = the customer's new reply on it, if that is
// what happened). `base` = the site's address, for the link to the inbox. Pure.
export function ticketNotice(t, { reply = null, base = '' } = {}) {
  const who = t.user_name ? `${t.user_name}${t.phone ? ` (${t.phone})` : ''}` : (t.phone || 'מספר חסוי');
  const topic = t.topic ? ` · ${TOPIC_HE[t.topic] || t.topic}` : '';
  const head = reply != null
    ? `💬 תשובה מהלקוח בפנייה #${t.id} — ${who}`
    : `${t.voicemail_hangup ? '📵' : '📩'} פנייה חדשה #${t.id} ${SOURCE_HE[t.source] || ''} — ${who}${topic}`.replace(/\s+/g, ' ');
  const body = short(reply != null ? reply : t.body, 500);
  const hint = t.source === 'phone'
    ? (t.phone ? `לחזור אליו מכאן: "תתקשר ל-${t.phone}"` : 'מספר חסוי — אין לאן לחזור')
    : `לענות מכאן: "תענה לפנייה ${t.id}: …"`;
  return [head, body ? `"${body}"` : null, `${hint}${base ? `\n${String(base).replace(/\/+$/, '')}/admin/support` : ''}`].filter(Boolean).join('\n');
}

async function tell(messageId, reply) {
  if (String(await getSetting('support.notify_whatsapp', '1')).trim() === '0') return 0;
  const [t] = await query(
    `SELECT m.id, m.source, m.phone, m.topic, m.body, m.voicemail_hangup, u.full_name AS user_name
       FROM support_messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ? AND m.deleted_at IS NULL`, [Number(messageId)]);
  if (!t) return 0;
  const admins = await query(
    `SELECT a.id, a.phone, a.email,
            (SELECT MAX(w.created_at) FROM whatsapp_messages w WHERE w.phone = a.phone AND w.direction = 'in') AS last_in
       FROM admins a WHERE a.role = 'superadmin' AND a.is_active = TRUE AND (a.phone IS NOT NULL OR a.email IS NOT NULL)`);
  const from = normalizePhone(t.phone);
  const text = ticketNotice(t, { reply, base: env.publicUrl });
  let told = 0;
  for (const a of admins) {
    if (a.phone && from && normalizePhone(a.phone) === from) continue; // the admin's own test ticket
    for (const ch of reminderChannels({ lastInboundAt: a.last_in, hasPhone: Boolean(a.phone), hasEmail: Boolean(a.email) })) {
      try {
        if (ch === 'whatsapp') {
          const { sendText } = await import('../whatsapp/client.js');
          const s = await sendText({ phone: a.phone, text, kind: 'ticket_alert' });
          if (!s?.ok) continue;
        } else {
          const { sendEmail } = await import('./email.js');
          await sendEmail({ to: a.email, subject: text.split('\n')[0].replace(/^[^\p{L}\p{N}]+/u, ''), text, kind: 'other', adminId: a.id, ref: `ticket:${t.id}` });
        }
        told += 1;
        break;
      } catch (e) { console.error(`[support] ticket ${t.id} notice to admin ${a.id} via ${ch} failed:`, e.message); }
    }
  }
  return told;
}

// A ticket was just written.
export function notifyNewTicket(messageId) {
  return tell(messageId, null).catch((e) => { console.error('[support] new-ticket notice failed:', e.message); return 0; });
}
// The customer answered on an existing ticket.
export function notifyTicketReply(messageId, body) {
  return tell(messageId, String(body ?? '')).catch((e) => { console.error('[support] reply notice failed:', e.message); return 0; });
}
