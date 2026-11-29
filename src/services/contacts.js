// Contacts = the by-phone people who reach us but are NOT registered app accounts.
// A contact is a crm_leads row (migration 97 extended it): the first time an
// unknown number calls the line or messages on WhatsApp we open a contact for it,
// so everything about that person collects in one card and a second call just
// accumulates on the same contact. Registered users are never duplicated here —
// they already live in `users`, and the card aggregates them by user_id + phones.
//
// This runs on the hot inbound path (every call arrival, every WhatsApp message),
// so it is idempotent per phone, cheap (one indexed read, one write), and never
// throws into the caller: a contact we failed to open must not drop a real call.
import { query, withTransaction } from '../db/pool.js';
import { normalizePhone } from './phone.js';
import { logAction, actorStr } from './audit.js';

// Human label for the auto-opened contact's `source`, by the channel it arrived on.
const SOURCE_LABEL = { phone: 'שיחה', whatsapp: 'וואטסאפ', web: 'אתר' };

// Placeholder name for a brand-new auto-opened contact until an admin renames it:
// "phone-0501234567" for a call, "whatsapp-0501234567" for a message — so the
// channel the person first came through is visible at a glance in any list.
const autoName = (channel, phone) => `${channel}-${phone}`;

// Find-or-create the contact for `rawPhone`. Returns { id, created } or null when
// the number is unusable. `channel` is how they reached us this time; `name`/`note`
// seed a brand-new contact only (an existing one is never overwritten from here).
// `actor` stamps who opened it ({ type:'ivr'|'whatsapp'|'system', id }).
// `create: false` only refreshes an EXISTING contact (last_contact_at) and returns
// null for a number that has none — the inbound call / WhatsApp paths use it, so an
// unknown number no longer opens a sales card by itself (2026-11-29, owner decision:
// the leads list filled with phone-05… rows). A card is opened only by a person.
export async function ensureContact(rawPhone, { channel = 'phone', name = null, note = null, actor = null, create = true } = {}) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return null;
  try {
    // Find-or-create atomically: crm_leads.phone has only a non-unique index, so a
    // plain find-then-insert lets two simultaneous first touches from the same new
    // number (e.g. a call and a WhatsApp) both insert → duplicate contacts. The
    // SELECT … FOR UPDATE takes a next-key/gap lock on idx_phone for this value, so
    // the second touch waits for the first to commit and then finds its row.
    const result = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        'SELECT id FROM crm_leads WHERE phone = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1 FOR UPDATE',
        [phone],
      );
      if (rows[0]) {
        await conn.query('UPDATE crm_leads SET last_contact_at = CURRENT_TIMESTAMP WHERE id = ?', [rows[0].id]);
        return { id: rows[0].id, created: false };
      }
      if (!create) return null;
      // New contact. Name defaults to "<channel>-<number>" until an admin renames it.
      const label = (name && String(name).trim()) || autoName(channel, phone);
      const [r] = await conn.query(
        `INSERT INTO crm_leads (name, phone, source, first_channel, auto_created, last_contact_at, notes, created_by)
         VALUES (?,?,?,?,1,CURRENT_TIMESTAMP,?,?)`,
        [label.slice(0, 100), phone, SOURCE_LABEL[channel] || channel, channel, note || null, actorStr(actor) || 'system'],
      );
      return { id: r.insertId, created: true };
    });
    // Audit AFTER the transaction commits — logAction grabs its own pooled
    // connection, so writing it inside the transaction would hold one connection
    // while waiting for another and can exhaust the pool under load. It swallows
    // its own errors, so a logging failure never affects the returned contact.
    if (result?.created) await logAction(actor, 'contact_auto_create', 'crm_lead', result.id, { phone, channel });
    return result;
  } catch (e) {
    // Never let contact-opening break the call/message it rode in on.
    console.error(`[contacts] ensureContact(${phone}) failed:`, e.message);
    return null;
  }
}
