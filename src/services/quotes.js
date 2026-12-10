// הצעות מחיר — price quotes the office writes for a sales card (crm_quotes,
// migration 112). A quote is Zimna's own document, shown to the customer on a
// public page by its token; approving it writes a normal order (services/crm.js
// createOrder), so everything after that — payment, invoice, pay link — is the
// ordinary order flow. `actor` is the audit stamp; the caller logs the action.
import crypto from 'node:crypto';
import { query, withNamedLock } from '../db/pool.js';
import { errors } from '../config/errors.js';
import { createOrder } from './crm.js';

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// Today's date in Israel (YYYY-MM-DD) — a quote "valid until the 31st" is valid
// through the end of that day here, whatever the server's clock zone is.
export const todayIL = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(now);

// 'open' | 'expired' | 'approved' | 'cancelled'. Pure: q = { status, valid_until 'YYYY-MM-DD'|null }.
export function quoteState(q, today = todayIL()) {
  if (q?.status === 'cancelled') return 'cancelled';
  if (q?.status === 'approved') return 'approved';
  if (q?.valid_until && String(q.valid_until).slice(0, 10) < today) return 'expired';
  return 'open';
}

// What the document lists. The catalog lines when they explain the price: summing to
// it exactly, or to more (the difference is shown as a discount). A price ABOVE the
// lines, or a quote with no lines, shows its description alone. Pure.
export function quoteLines(q) {
  let items = null;
  try { items = q?.items ? (typeof q.items === 'string' ? JSON.parse(q.items) : q.items) : null; } catch { items = null; }
  if (!Array.isArray(items) || !items.length) return { items: null, discount: 0 };
  const sum = round2(items.reduce((a, i) => a + Number(i.total || 0), 0));
  const amount = round2(q.amount);
  if (sum + 0.005 < amount) return { items: null, discount: 0 };
  return {
    items: items.map((i) => ({ label: i.label, qty: Number(i.qty), unit: Number(i.unit), total: Number(i.total) })),
    discount: Math.max(0, round2(sum - amount)),
  };
}

// '' / null → null (no end date); else a real YYYY-MM-DD that has not passed.
export function cleanValidUntil(v, today = todayIL()) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const s = String(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) throw errors.validation('תאריך התוקף אינו תקין', { valid_until: 'date' });
  if (s < today) throw errors.validation('תאריך התוקף כבר עבר', { valid_until: 'past' });
  return s;
}

// One change at a time per quote: an edit and an approval must not interleave.
export const quoteLock = (id) => `crm_quote_${Number(id)}`;

const COLS = `q.id, q.lead_id, q.description, q.items, q.amount, q.notes, DATE_FORMAT(q.valid_until, '%Y-%m-%d') AS valid_until,
              q.status, q.token, q.sent_at, q.approved_at, q.approved_by, q.order_id, q.created_at`;
const shape = (q) => ({ ...q, amount: Number(q.amount), state: quoteState(q) });

export async function createQuote({ leadId, description, amount, notes = null, items = null, validUntil = null, actor = null }) {
  const desc = String(description || '').trim();
  const amt = Number(amount);
  if (!desc) throw errors.validation('description required', { description: 'required' });
  if (!Number.isFinite(amt) || amt <= 0) throw errors.validation('amount must be > 0', { amount: '>0' });
  const until = cleanValidUntil(validUntil);
  const [lead] = await query('SELECT id, name FROM crm_leads WHERE id = ? AND deleted_at IS NULL', [Number(leadId)]);
  if (!lead) throw errors.notFound();
  const r = await query(
    'INSERT INTO crm_quotes (lead_id, description, items, amount, notes, valid_until, token, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [lead.id, desc.slice(0, 255), items?.length ? JSON.stringify(items) : null, round2(amt), notes ? String(notes).slice(0, 255) : null, until,
      crypto.randomBytes(16).toString('hex'), actor],
  );
  return { id: r.insertId, lead_id: lead.id, lead_name: lead.name, description: desc, amount: round2(amt), valid_until: until };
}

// The quotes of these sales cards, newest first (cancelled ones included — they can be restored).
export async function listQuotes(leadIds) {
  const ids = (Array.isArray(leadIds) ? leadIds : [leadIds]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return [];
  const rows = await query(
    `SELECT ${COLS} FROM crm_quotes q WHERE q.lead_id IN (${ids.map(() => '?').join(',')}) AND q.deleted_at IS NULL ORDER BY q.id DESC LIMIT 200`, ids);
  return rows.map(shape);
}

// One quote with the sales card it was written for: by id or by its public token.
export async function quoteWithLead(where, value) {
  const [q] = await query(
    `SELECT ${COLS}, l.name AS lead_name, l.email AS lead_email, l.phone AS lead_phone, l.user_id AS lead_user_id
       FROM crm_quotes q JOIN crm_leads l ON l.id = q.lead_id
      WHERE ${where} AND q.deleted_at IS NULL AND l.deleted_at IS NULL`, [value]);
  return q ? shape(q) : null;
}

// Turn an open quote into an order. `by` = who agreed: 'customer' (the public page)
// or the admin's stamp. One at a time per quote — two presses (the customer and the
// office, two tabs) must not write two orders: the second finds it approved and gets
// the order the first one wrote ({ already: true }).
// `seenAmount` = the price on the screen of whoever pressed: the office may have
// edited the quote since that page was loaded, and nobody approves a price they did
// not see — a different price is refused and the page reloads.
// The quote is CLAIMED (status → approved) before the order is written and the order
// is attached after: a failure in between can leave an approved quote with no order
// (refused below, the office sorts it out) but never two orders for one quote.
export async function approveQuote({ id, by, actor = null, seenAmount = undefined }) {
  const r = await withNamedLock(quoteLock(id), 10, async () => {
    const q = await quoteWithLead('q.id = ?', Number(id));
    if (!q) throw errors.notFound();
    if (q.state === 'approved' && q.order_id) return { quote: q, order_id: q.order_id, already: true };
    if (q.state === 'approved') throw errors.validation('הצעת המחיר כבר אושרה, אך ההזמנה לא נפתחה — פנו אלינו ונשלים זאת');
    if (seenAmount !== undefined && seenAmount !== null && Math.abs(round2(seenAmount) - round2(q.amount)) >= 0.005) {
      throw errors.validation('הצעת המחיר עודכנה מאז שנפתח הדף — בדקו את ההצעה המעודכנת ואשרו שוב', { amount: 'changed' });
    }
    if (q.state === 'cancelled') throw errors.validation('הצעת המחיר בוטלה');
    if (q.state === 'expired') throw errors.validation('תוקף הצעת המחיר פג — פנו אלינו לקבלת הצעה מעודכנת');
    let items = null;
    try { items = q.items ? JSON.parse(q.items) : null; } catch { items = null; }
    const claim = await query(
      "UPDATE crm_quotes SET status = 'approved', approved_at = UTC_TIMESTAMP(), approved_by = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND status = 'open'",
      [String(by || 'customer').slice(0, 32), actor, q.id]);
    if (!claim.affectedRows) throw errors.validation('הצעת המחיר השתנתה — רעננו את הדף');
    let order;
    try {
      order = await createOrder({
        leadId: q.lead_id, description: q.description, amount: q.amount, items: Array.isArray(items) ? items : null,
        notes: [q.notes, `לפי הצעת מחיר ${q.id}`].filter(Boolean).join(' · ').slice(0, 255), actor,
      });
    } catch (e) {
      // No order was written: the quote goes back to open, to be approved again.
      await query("UPDATE crm_quotes SET status = 'open', approved_at = NULL, approved_by = NULL WHERE id = ? AND status = 'approved' AND order_id IS NULL", [q.id]).catch(() => {});
      throw e;
    }
    try {
      await query('UPDATE crm_quotes SET order_id = ? WHERE id = ?', [order.id, q.id]);
    } catch (e) {
      console.error(`[quotes] order ${order.id} written for quote ${q.id} but not attached: ${e.message}`);
    }
    return { quote: q, order_id: order.id, already: false };
  });
  if (!r.locked) throw errors.validation('הצעת המחיר מטופלת כרגע — נסו שוב בעוד רגע');
  return r.value;
}
