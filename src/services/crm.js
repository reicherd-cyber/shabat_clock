// CRM rows — leads, orders, payments — as functions, so the admin panel routes
// (api/routes/admin.js) and the admin assistant (adminAssistant.js: WhatsApp
// and the phone) write the very same rows the very same way (2026-11-01).
// `actor` is the audit stamp ('admin:<id>'); the caller logs the action.
import { query, withNamedLock } from '../db/pool.js';
import { errors } from '../config/errors.js';
import { normalizePhone } from './phone.js';

export const CRM_STATUSES = ['new', 'interested', 'not_interested', 'customer'];
export const PAYMENT_METHODS = ['cash', 'transfer', 'bit', 'credit', 'check', 'other'];

// crm_leads.devices is a LIST since migration 33: one entry per physical device,
// each its channel count ("4,4" = two 4-channel units). The assistant hears a
// count and a channel size; this folds them into that list.
export const devicesCsv = (count, channels) => {
  const n = Number(count); const c = String(channels || '').trim();
  if (!c || !['1', '2', '3', '4'].includes(c)) return null;
  return Array.from({ length: Number.isInteger(n) && n > 0 ? Math.min(n, 20) : 1 }, () => c).join(',');
};

export async function createLead({ name, phone = null, email = null, city = null, source = null, notes = null, devices = null, follow_up = null, actor = null }) {
  const clean = String(name || '').trim();
  if (clean.length < 2) throw errors.validation('name required', { name: '2+ chars' });
  const r = await query(
    `INSERT INTO crm_leads (name, phone, email, city, source, notes, devices, follow_up, created_by)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [clean.slice(0, 100), phone ? normalizePhone(phone) || String(phone).slice(0, 20) : null, email || null, city ? String(city).slice(0, 60) : null,
      source || null, notes || null, devices ? String(devices).slice(0, 100) : null, follow_up || null, actor],
  );
  return { id: r.insertId, name: clean };
}

// A LIKE pattern from user text: % and _ are wildcards, so they are escaped.
const likeEscape = (t) => String(t).replace(/[\\%_]/g, (ch) => '\\' + ch);

// Leads whose name or phone matches `q` (a name fragment or digits), live only.
export async function findLeads(q, { limit = 8 } = {}) {
  const text = String(q || '').trim();
  if (!text) return [];
  const digits = text.replace(/\D/g, '');
  const rows = await query(
    `SELECT l.id, l.name, l.phone, l.city, l.status,
            (SELECT COUNT(*) FROM crm_orders o WHERE o.lead_id = l.id AND o.deleted_at IS NULL AND o.status = 'open') AS open_orders
       FROM crm_leads l
      WHERE l.deleted_at IS NULL AND (l.name LIKE ? ${digits.length >= 7 ? 'OR l.phone LIKE ?' : ''})
      ORDER BY l.updated_at DESC, l.id DESC LIMIT ?`,
    digits.length >= 7 ? [`%${likeEscape(text)}%`, `%${normalizePhone(digits) || digits}%`, limit] : [`%${likeEscape(text)}%`, limit],
  );
  return rows;
}

// The sales card of an EXISTING system user (one live lead per user), opened from
// the account's own details when there is none yet. Returns { id, created, name }.
// Find-or-create under a per-user lock: two requests at once (two admins, a double
// press, the customer ordering at that moment) must not each open a card.
export async function leadForUser(userId, actor = null) {
  const r = await withNamedLock(`crm_lead_user_${Number(userId)}`, 10, () => leadForUserLocked(userId, actor));
  if (!r.locked) throw errors.validation('כרטיס הלקוח נפתח כרגע — נסו שוב בעוד רגע');
  return r.value;
}
async function leadForUserLocked(userId, actor = null) {
  const [u] = await query(
    `SELECT u.id, u.full_name, u.email,
            (SELECT GROUP_CONCAT(p.phone ORDER BY p.is_primary DESC, p.id SEPARATOR ', ')
               FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL) AS phones
       FROM users u WHERE u.id = ?`, [Number(userId)]);
  if (!u) throw errors.notFound();
  const [lead] = await query('SELECT id FROM crm_leads WHERE user_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 1', [u.id]);
  if (lead) return { id: lead.id, created: false, name: u.full_name, user_id: u.id };
  const r = await query(
    "INSERT INTO crm_leads (name, phone, email, status, user_id, source, created_by) VALUES (?,?,?,'customer',?,'משתמש במערכת',?)",
    [String(u.full_name).slice(0, 100), u.phones ? String(u.phones).slice(0, 255) : null, u.email || null, u.id, actor],
  );
  return { id: r.insertId, created: true, name: u.full_name, user_id: u.id };
}

// items = the priced catalog lines (services/catalog.js priceOrder), or null for a free-text order.
// payPref = how a customer who ordered from their own panel asked to pay ('card' | 'rep'); null for an admin's order.
// billing = the customer's own invoice / contact / address details (services/orderBilling.js), or null.
// quoteId = the price quote this order is opened from (crm_orders.quote_id is UNIQUE: a
// second order for the same quote is refused by the database), or null.
export async function createOrder({ leadId, description, amount, notes = null, items = null, payPref = null, billing = null, actor = null, quoteId = null, keepStatus = false }) {
  const desc = String(description || '').trim();
  const amt = Number(amount);
  if (!desc) throw errors.validation('description required', { description: 'required' });
  if (!Number.isFinite(amt) || amt < 0) throw errors.validation('amount must be >= 0', { amount: '>=0' });
  const [lead] = await query('SELECT id, name FROM crm_leads WHERE id = ? AND deleted_at IS NULL', [Number(leadId)]);
  if (!lead) throw errors.notFound();
  const r = await query(
    'INSERT INTO crm_orders (lead_id, description, amount, notes, items, pay_pref, billing, created_by, quote_id) VALUES (?,?,?,?,?,?,?,?,?)',
    [lead.id, desc.slice(0, 255), amt, notes || null, items?.length ? JSON.stringify(items) : null, ['card', 'rep'].includes(payPref) ? payPref : null, billing ? JSON.stringify(billing) : null, actor, quoteId ? Number(quoteId) : null],
  );
  // An order makes the lead a customer — the pipeline moves by itself (keepStatus:
  // not for the superadmin's ₪1 test order, which is no sale).
  if (!keepStatus) await query("UPDATE crm_leads SET status = 'customer', updated_by = ? WHERE id = ? AND status <> 'customer'", [actor, lead.id]);
  return { id: r.insertId, lead_id: lead.id, lead_name: lead.name, description: desc, amount: amt };
}

// An order's description or amount was edited: do its catalog lines still describe it?
// They are what the invoice lists (cardcom.js productsFor) whenever they add up to the
// amount — so after a real change of wording or price they must go, or the invoice
// would list the ORIGINAL products under the new description. Returns the extra
// fields for the UPDATE ({ items: null } or {}). f = the cleaned edit.
export async function staleItemsAfterEdit(orderId, f) {
  if (f.description === undefined && f.amount === undefined) return {};
  const [cur] = await query('SELECT description, amount, items FROM crm_orders WHERE id = ?', [Number(orderId)]);
  if (!cur || !cur.items) return {};
  const reworded = f.description !== undefined && String(f.description) !== String(cur.description || '');
  const repriced = f.amount !== undefined && Math.abs(Number(f.amount) - Number(cur.amount)) >= 0.005;
  return reworded || repriced ? { items: null } : {};
}

// `doc` = the invoice Cardcom issued for this payment ({doc_type, doc_number, doc_url}) or null.
export async function addPayment({ orderId, amount, method = 'cash', paidOn, note = null, doc = null, actor = null }) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) throw errors.validation('amount must be > 0', { amount: '>0' });
  if (!PAYMENT_METHODS.includes(method)) throw errors.validation('unknown method');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(paidOn || ''))) throw errors.validation('paid_on must be YYYY-MM-DD', { paid_on: 'date' });
  const [order] = await query(
    `SELECT o.id, o.description, o.amount, l.name AS lead_name FROM crm_orders o JOIN crm_leads l ON l.id = o.lead_id
      WHERE o.id = ? AND o.deleted_at IS NULL`, [Number(orderId)]);
  if (!order) throw errors.notFound();
  const r = await query(
    'INSERT INTO crm_payments (order_id, amount, method, paid_on, note, doc_type, doc_number, doc_url, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [order.id, amt, method, paidOn, note || null, doc?.doc_type || null, doc?.doc_number || null, doc?.doc_url || null, actor],
  );
  return { id: r.insertId, order_id: order.id, lead_name: order.lead_name, description: order.description, amount: amt, method, paid_on: paidOn };
}

// Open orders with what was paid on each — the "what is still open" view.
export async function listOpenOrders({ leadId = null, limit = 40 } = {}) {
  return query(
    `SELECT o.id, o.description, o.amount, o.created_at, l.id AS lead_id, l.name AS lead_name, l.phone AS lead_phone,
            COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS paid
       FROM crm_orders o JOIN crm_leads l ON l.id = o.lead_id
      WHERE o.deleted_at IS NULL AND l.deleted_at IS NULL AND o.status = 'open' ${leadId ? 'AND l.id = ?' : ''}
      ORDER BY o.id DESC LIMIT ?`,
    leadId ? [Number(leadId), limit] : [limit],
  );
}
