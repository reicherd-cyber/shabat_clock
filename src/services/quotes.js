// הצעות מחיר — price quotes the office writes for a sales card (crm_quotes,
// migration 112). A quote is Zimna's own document, shown to the customer on a
// public page by its token; approving it writes a normal order (services/crm.js
// createOrder), so everything after that — payment, invoice, pay link — is the
// ordinary order flow. `actor` is the audit stamp; the caller logs the action.
import crypto from 'node:crypto';
import { query, withNamedLock } from '../db/pool.js';
import { errors } from '../config/errors.js';
import { createOrder } from './crm.js';
import { priceOrder } from './catalog.js';

// The one-line description the catalog gives these priced lines (services/catalog.js) —
// what a quote's description is until the office rewrites it.
export const catalogWording = (items) => priceOrder(
  items.map((i) => ({ key: i.key, label: i.label, channels: i.channels, install: i.install, price: i.unit })),
  items.map((i) => ({ key: i.key, qty: i.qty })),
).description;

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
  // Round-tripped: JS rolls an impossible day over ("02-31" → 3 March) instead of refusing it.
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw errors.validation('תאריך התוקף אינו תקין', { valid_until: 'date' });
  if (s < today) throw errors.validation('תאריך התוקף כבר עבר', { valid_until: 'past' });
  return s;
}

// One change at a time per quote: an edit and an approval must not interleave.
export const quoteLock = (id) => `crm_quote_${Number(id)}`;

const COLS = `q.id, q.lead_id, q.description, q.items, q.amount, q.notes, DATE_FORMAT(q.valid_until, '%Y-%m-%d') AS valid_until,
              q.status, q.token, q.sent_at, q.approved_at, q.approved_by, q.order_id, q.created_at`;
// A stamp of everything the customer reads on the quote. Whoever approves sends back
// the stamp of the page they were looking at; a quote edited since has another one.
export function quoteVersion(q) {
  const text = JSON.stringify([String(q.description || ''), String(q.items || ''), round2(q.amount), String(q.notes || ''), String(q.valid_until || '')]);
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
const shape = (q) => ({ ...q, amount: Number(q.amount), state: quoteState(q), version: quoteVersion(q) });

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

// The note every order opened from a quote ends with — how such an order is found again.
const quoteMark = (id) => `לפי הצעת מחיר ${Number(id)}`;
// The id of the order written for this quote, or null — by the order's own link to
// the quote (crm_orders.quote_id, migration 114; unique, and nothing the office edits).
// A removed order still counts: its quote was used.
async function orderOfQuote(q) {
  const [o] = await query('SELECT id FROM crm_orders WHERE quote_id = ? LIMIT 1', [q.id]);
  return o ? o.id : null;
}

// Turn an open quote into an order. `by` = who agreed: 'customer' (the public page)
// or the admin's stamp. One at a time per quote — two presses (the customer and the
// office, two tabs) must not write two orders: the second finds it approved and gets
// the order the first one wrote ({ already: true }).
// `seenVersion` = the stamp (quoteVersion) of the quote as it stood on the screen of
// whoever pressed: the office may have edited it since that page was loaded, and nobody
// approves wording or a price they did not see — another stamp is refused and the page
// reloads. Required: an approval that does not say what it saw is refused.
// The quote is CLAIMED (status → approved) before the order is written and the order
// is attached after: a failure in between can leave an approved quote with no order
// (refused below, the office sorts it out) but never two orders for one quote.
export async function approveQuote({ id, by, actor = null, seenVersion }) {
  const r = await withNamedLock(quoteLock(id), 10, async () => {
    const q = await quoteWithLead('q.id = ?', Number(id));
    if (!q) throw errors.notFound();
    if (q.state === 'approved' && q.order_id) return { quote: q, order_id: q.order_id, already: true };
    // Approved with no order attached — an approval that broke off half way. Its
    // order may exist (the attach failed after the order was written): find it by the
    // mark it carries and attach it. Either way this approval is only COMPLETED now, so
    // it is reported as new (already: false, recovered: true) and the caller logs it
    // and tells the office — the attempt that broke off did neither.
    let claimed = false;
    if (q.state === 'approved') {
      const found = await orderOfQuote(q);
      if (found) {
        await query('UPDATE crm_quotes SET order_id = ? WHERE id = ?', [found, q.id]);
        return { quote: q, order_id: found, already: false, recovered: true };
      }
      // No order anywhere. The customer cannot fix that; the office can: its approve
      // (the order card's "פתח הזמנה") writes the order now — the claim is already held.
      if (by === 'customer') {
        // The customer is told to call — the office must hear it too, not wait for the call.
        console.error(`[quotes] quote ${q.id} is approved with no order — the customer pressed approve again`);
        import('../monitor/health.js')
          .then((m) => m.alertAdmins(`quote_stuck:${q.id}`, `הצעת מחיר ${q.id} אושרה אך ההזמנה לא נפתחה — ${q.lead_name}`,
            `${q.lead_name} אישר/ה את הצעת מחיר ${q.id} (${q.description} — ₪${q.amount}), אבל ההזמנה לא נפתחה בגלל תקלה.\nיש לפתוח את כרטיס הלקוח וללחוץ על ״פתח הזמנה״ בהצעת המחיר.`))
          .catch(() => {});
        throw errors.validation('הצעת המחיר כבר אושרה, אך ההזמנה לא נפתחה — פנו אלינו ונשלים זאת');
      }
      claimed = true;
    }
    // The public page approves only a quote the office has sent: opening the link to
    // look at a draft must not turn it into "the customer approved".
    if (by === 'customer' && !q.sent_at) throw errors.validation('הצעת המחיר עדיין לא נשלחה — אי אפשר לאשר אותה מכאן');
    if (String(seenVersion || '') !== q.version) {
      throw errors.validation('הצעת המחיר עודכנה מאז שנפתח הדף — בדקו את ההצעה המעודכנת ואשרו שוב', { version: 'changed' });
    }
    if (q.state === 'cancelled') throw errors.validation('הצעת המחיר בוטלה');
    if (q.state === 'expired') throw errors.validation('תוקף הצעת המחיר פג — פנו אלינו לקבלת הצעה מעודכנת');
    // What the order will list is worked out BEFORE the quote is claimed: nothing that
    // can throw may stand between the claim and the order write (a claimed quote with
    // no order cannot be approved again). Lines that cannot be read are simply not listed.
    // The order lists the catalog lines only when they add up to its price (lines at
    // list price beside a discounted total would read as a mistake) and only while the
    // quote still reads as the catalog wrote it (the invoice lists these lines, and must
    // not list catalog products under wording the office rewrote).
    let orderItems = null;
    try {
      const items = q.items ? JSON.parse(q.items) : null;
      if (Array.isArray(items) && items.length) {
        const sum = round2(items.reduce((a, i) => a + Number(i.total || 0), 0));
        if (Math.abs(sum - round2(q.amount)) < 0.005 && String(q.description) === catalogWording(items)) orderItems = items;
      }
    } catch { orderItems = null; }
    if (!claimed) {
      const claim = await query(
        "UPDATE crm_quotes SET status = 'approved', approved_at = UTC_TIMESTAMP(), approved_by = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND status = 'open'",
        [String(by || 'customer').slice(0, 32), actor, q.id]);
      if (!claim.affectedRows) throw errors.validation('הצעת המחיר השתנתה — רעננו את הדף');
    }
    const mark = quoteMark(q.id);
    let order;
    try {
      order = await createOrder({
        leadId: q.lead_id, description: q.description, amount: q.amount, items: orderItems,
        notes: [q.notes ? String(q.notes).slice(0, 255 - mark.length - 3) : null, mark].filter(Boolean).join(' · '), actor, quoteId: q.id,
      });
    } catch (e) {
      // createOrder can fail AFTER its order row was written (its follow-up update of the
      // sales card). Reopening the quote then would let a second order be written, so
      // look for the row first: found → this approval did succeed.
      let written;
      try { written = await orderOfQuote(q); } catch (lookup) {
        // Cannot tell whether the order exists: the quote stays approved (a later
        // approve finds and attaches the order, or says none was opened) — never reopened blind.
        console.error(`[quotes] quote ${q.id}: order write failed (${e.message}) and the order could not be looked up (${lookup.message})`);
        throw e;
      }
      if (written) {
        // Not attached now? The next approve / read of the quote attaches it (above).
        await query('UPDATE crm_quotes SET order_id = ? WHERE id = ?', [written, q.id]).catch((err) => console.error(`[quotes] order ${written} of quote ${q.id} not attached: ${err.message}`));
        return { quote: q, order_id: written, already: false };
      }
      // No order was written: the quote goes back to open, to be approved again — but
      // not when this was the office completing an approval that had broken off: the
      // record that it WAS approved (by whom, when) stays, and the office tries again.
      if (!claimed) await query("UPDATE crm_quotes SET status = 'open', approved_at = NULL, approved_by = NULL WHERE id = ? AND status = 'approved' AND order_id IS NULL", [q.id]).catch(() => {});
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
