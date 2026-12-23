// Cardcom: card payments on Cardcom's hosted page + legal invoices (חשבונית מס-קבלה).
//
// Card data never touches this server: we ask Cardcom for a hosted payment page
// (LowProfile/Create), the customer pays THERE, and Cardcom tells us by webhook +
// redirect. Neither is trusted — the only source of truth is LowProfile/GetLpResult,
// which settle() calls before any payment is recorded.
//
// Mode is fixed PER SERVER, by that server's own .env: CARDCOM_MODE=live uses the
// real terminal (CARDCOM_*); anything else — including unset — is 'test' and uses
// the sandbox terminal (CARDCOM_*_TEST). It is deliberately NOT a database setting:
// dev and production share one database, so a setting could never tell them apart
// (and a click on dev would switch production). Production's .env says live; dev's
// says nothing, so dev can only ever be test.
import crypto from 'node:crypto';
import { query, withTransaction, withNamedLock } from '../db/pool.js';
import { errors, ApiError } from '../config/errors.js';
import { localParts } from './time.js';
import { getSetting } from './settings.js';
import { invoiceParty, parseBilling } from './orderBilling.js';
import { invoiceProvider } from './invoiceProvider.js';

const API = 'https://secure.cardcom.solutions/api/v11/';
// GetLpResult codes that mean "the customer has not finished yet" (not a failure).
const PENDING_CODES = new Set([5117, 5118, 5119]);
// A page we opened is handed back to the same order for this long (double-press guard).
const PAGE_REUSE_MIN = 20;
// …and for this long even after a failed/cancelled return (which otherwise opens a new page).
const FRESH_REUSE_SEC = 30;
// 'failed' is NOT final while the page can still be used: a declined first card
// followed by a good one on the same page must still be recorded. Re-verified for a day.
const RECHECK_FAILED_MS = 24 * 3600 * 1000;
export const DOC_TYPE = 'TaxInvoiceAndReceipt'; // חשבונית מס-קבלה
export const PROFORMA_DOC_TYPE = 'ProformaInvoice'; // חשבון עסקה — a request to pay, before any payment
// Non-card payments we can issue an invoice for, and how the payment line reads.
export const MANUAL_DOC_METHODS = { cash: 'מזומן', transfer: 'העברה בנקאית', bit: 'ביט' };

// ── pure helpers (unit-tested) ────────────────────────────────────────────────

// Which credentials a mode uses. Returns null when that mode isn't configured.
export function credsFor(mode, env = process.env) {
  const sfx = mode === 'live' ? '' : '_TEST';
  const terminal = Number(env[`CARDCOM_TERMINAL${sfx}`]);
  const apiName = env[`CARDCOM_API_NAME${sfx}`] || '';
  const apiPassword = env[`CARDCOM_API_PASSWORD${sfx}`] || '';
  if (!Number.isInteger(terminal) || terminal <= 0 || !apiName) return null;
  return { mode: mode === 'live' ? 'live' : 'test', terminal, apiName, apiPassword };
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// The most payments (תשלומים) the customer may split a charge into on Cardcom's
// page: setting cardcom.max_payments, 12 unless set, within what Cardcom accepts
// (1–36). 1 = no installments offered.
export const DEFAULT_MAX_PAYMENTS = 12;
export function clampPayments(v) {
  const n = Number(String(v ?? '').trim() || DEFAULT_MAX_PAYMENTS);
  return Number.isInteger(n) && n >= 1 && n <= 36 ? n : DEFAULT_MAX_PAYMENTS;
}

// Invoice lines for a payment of `amount` on `order`. Cardcom requires the lines to
// sum to the amount charged, so: paying the whole order → its real catalog lines;
// paying part of it → one "on account" line (the items can't be split honestly).
export function productsFor(order, amount) {
  const amt = round2(amount);
  let items = null;
  try { items = order.items ? JSON.parse(order.items) : null; } catch { items = null; }
  const full = Math.abs(amt - round2(order.amount)) < 0.005;
  if (full && Array.isArray(items) && items.length) {
    const lines = items.map((i) => ({ Description: String(i.label).slice(0, 250), UnitCost: round2(i.unit), Quantity: Number(i.qty) }));
    const sum = round2(lines.reduce((a, l) => a + l.UnitCost * l.Quantity, 0));
    if (Math.abs(sum - amt) < 0.005) return lines;
  }
  const what = String(order.description || '').slice(0, 180);
  return [{ Description: full ? (what || `הזמנה ${order.id}`) : `תשלום על חשבון הזמנה ${order.id} — ${what}`.slice(0, 250), UnitCost: amt, Quantity: 1 }];
}

// The invoice header from the customer card.
export function documentFor(lead, products) {
  const email = String(lead.email || '').trim();
  const doc = { DocumentTypeToCreate: DOC_TYPE, Name: String(lead.name || 'לקוח').slice(0, 50), Products: products, IsSendByEmail: Boolean(email) };
  if (email) doc.Email = email;
  if (lead.tax_id) doc.TaxId = String(lead.tax_id).replace(/\D/g, '').slice(0, 9);
  if (lead.city) doc.City = String(lead.city).slice(0, 50);
  if (lead.address) doc.AddressLine1 = String(lead.address).slice(0, 50);
  const mobile = String(lead.phone || '').split(',')[0].replace(/[^\d+]/g, '');
  if (mobile) doc.Mobile = mobile.slice(0, 15);
  return doc;
}

// The proforma (חשבון עסקה) for what is still due on an order. Whole order still
// due → its real lines; part already paid → one line for the balance. It is NOT
// e-mailed by Cardcom: the office sends it when it chooses (admin "שלח").
export function proformaDocumentFor(lead, order, due) {
  const amt = round2(due);
  const full = Math.abs(amt - round2(order.amount)) < 0.005;
  const what = String(order.description || '').slice(0, 180);
  const products = full
    ? productsFor(order, amt)
    : [{ Description: `יתרה לתשלום על הזמנה ${order.id}${what ? ` — ${what}` : ''}`.slice(0, 250), UnitCost: amt, Quantity: 1 }];
  return { ...documentFor(lead, products), DocumentTypeToCreate: PROFORMA_DOC_TYPE, IsSendByEmail: false };
}

// Classify a GetLpResult answer: 'paid' | 'paid_other' | 'pending' | 'failed'. Paid
// needs BOTH the page result and the card transaction itself to be 0. 'paid_other' =
// the card WAS charged, but a different amount than we asked for: money was taken, so
// it must be recorded (as what was really charged) and flagged — never "failed".
export function lpStatus(result, expectedAmount) {
  const code = Number(result?.ResponseCode);
  if (PENDING_CODES.has(code)) return 'pending';
  const t = result?.TranzactionInfo;
  if (code === 0 && t && Number(t.ResponseCode) === 0 && Number(t.TranzactionId) > 0) {
    return Math.abs(round2(t.Amount) - round2(expectedAmount)) < 0.005 ? 'paid' : 'paid_other';
  }
  return 'failed';
}

// What we keep from a paid result.
export function paidFields(result) {
  const t = result.TranzactionInfo || {};
  const d = result.DocumentInfo || {};
  const last4 = String(t.Last4CardDigitsString || t.Last4CardDigits || '').replace(/\D/g, '').padStart(4, '0').slice(-4);
  return {
    tranzaction_id: Number(t.TranzactionId) || null,
    approval_number: t.ApprovalNumber ? String(t.ApprovalNumber).slice(0, 20) : null,
    last4: last4 === '0000' && !t.Last4CardDigits && !t.Last4CardDigitsString ? null : last4,
    num_payments: Number(t.NumberOfPayments) || 1,
    doc_type: d.DocumentType || t.DocumentType || null,
    doc_number: Number(d.DocumentNumber || t.DocumentNumber) || null,
    doc_url: d.DocumentUrl || t.DocumentUrl || null,
  };
}

// ── Cardcom HTTP ──────────────────────────────────────────────────────────────

async function post(path, body) {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json().catch(() => null);
  if (!j) throw new Error(`Cardcom ${path}: HTTP ${res.status}`);
  return j;
}

export function modeFor(env = process.env) {
  return String(env.CARDCOM_MODE || '').trim().toLowerCase() === 'live' ? 'live' : 'test';
}
export async function cardcomMode() {
  return modeFor();
}
async function creds() {
  const c = credsFor(await cardcomMode());
  if (!c) throw errors.validation('קארדקום לא מוגדר בשרת (חסרים פרטי מסוף)');
  return c;
}
export async function maxPayments() {
  return clampPayments(await getSetting('cardcom.max_payments', '').catch(() => ''));
}
// For the UI: is Cardcom usable, and in which mode.
export async function cardcomStatus() {
  const mode = await cardcomMode();
  return { configured: Boolean(credsFor(mode)), mode };
}

// The switch for paying by card on the LIVE terminal (production). It was off from
// 2026-12-10 (owner's decision, while the accounting moved to Sumit) and is back on
// from 2026-12-17: Cardcom charges the card, Sumit issues the invoice. Off again since
// 2026-12-20: the live terminal 203812 has no pay page permission (Cardcom answers
// "No permission for module: DealLocations.LowProfile") — turn back on only after
// Cardcom enables the pay page on that terminal and a real payment went through. When true:
// no card option for customers, no pay links from the office, no new payment pages on
// a live server; a TEST-mode server (dev) keeps card payments either way, and payments
// already in flight are still verified and recorded (settle / webhook).
export const CARD_PAYMENTS_SUSPENDED_LIVE = true;
export const CARD_OFF_MSG = 'תשלום בכרטיס אשראי אינו זמין כרגע — לתשלום צרו קשר עם זימנא: 04-3131481';
// Pure: status = { configured, mode }.
export const cardPayAllowed = (status, suspended = CARD_PAYMENTS_SUSPENDED_LIVE) => Boolean(status?.configured) && !(suspended && status.mode === 'live');
// For everything that offers or opens a card payment: cardcomStatus() + `card`.
export async function cardPayStatus() {
  const s = await cardcomStatus();
  return { ...s, card: cardPayAllowed(s) };
}

// The superadmin's ₪1 test order (admin route /crm/leads/:id/test-order) is the one
// order that may still be paid by card while the live switch above is off — so the
// owner can try a real charge on production without opening card payments to
// customers. Recognised by what only that route writes: the fixed description, the
// ₪1 amount, and a creator who is a superadmin today.
export const TEST_ORDER = { description: 'בדיקת מערכת — הזמנת ניסיון', amount: 1 };
export const looksLikeTestOrder = (o) => Boolean(o) && o.description === TEST_ORDER.description && Math.abs(Number(o.amount) - TEST_ORDER.amount) < 0.005;
export async function isSuperTestOrder(order) {
  if (!looksLikeTestOrder(order)) return false;
  const m = /^admin:(\d+)$/.exec(String(order.created_by || ''));
  if (!m) return false;
  const [a] = await query("SELECT 1 AS ok FROM admins WHERE id = ? AND role = 'superadmin' AND is_active = 1", [Number(m[1])]);
  return Boolean(a);
}
// May THIS order be paid by card here: the general switch, or the test order above.
export async function cardAllowedForOrder(order) {
  const s = await cardPayStatus();
  return s.card || (s.configured && await isSuperTestOrder(order));
}

// ── orders ────────────────────────────────────────────────────────────────────

const ORDER_SQL = `SELECT o.id, o.lead_id, o.description, o.amount, o.status, o.items, o.pay_token, o.billing, o.created_by,
    COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS paid
  FROM crm_orders o WHERE o.deleted_at IS NULL AND `;
const LEAD_SQL = 'SELECT id, name, phone, email, city, tax_id, user_id FROM crm_leads WHERE id = ?';

export async function orderWithLead(where, param) {
  const [order] = await query(`${ORDER_SQL}${where}`, [param]);
  if (!order) return null;
  const [card] = await query(LEAD_SQL, [order.lead_id]);
  // A customer's own order carries the details its invoice is issued to.
  const lead = invoiceParty(card, parseBilling(order.billing));
  return { order, lead, due: round2(Number(order.amount) - Number(order.paid)) };
}

// The customer's stable pay link token for an order (created on first use).
export async function ensurePayToken(orderId) {
  const [o] = await query('SELECT id, pay_token FROM crm_orders WHERE id = ? AND deleted_at IS NULL', [Number(orderId)]);
  if (!o) throw errors.notFound();
  if (o.pay_token) return o.pay_token;
  const token = crypto.randomBytes(16).toString('hex');
  await query('UPDATE crm_orders SET pay_token = ? WHERE id = ? AND pay_token IS NULL', [token, o.id]);
  const [again] = await query('SELECT pay_token FROM crm_orders WHERE id = ?', [o.id]);
  return again.pay_token;
}

// Open a hosted payment page for what is still due on the order. `baseUrl` is the
// public origin Cardcom redirects the customer back to and posts the webhook to.
// Two presses at once (two tabs, a spouse with the same link) must not open two
// pages for the full balance — both paid meant two charges. The whole lookup-or-open
// runs under a per-order lock, so the second press waits and gets the first's page.
export async function createPaymentPage(args) {
  const pre = await orderWithLead('o.pay_token = ?', args.payToken);
  if (!pre) throw errors.notFound();
  const r = await withNamedLock(`cardcom_page_${pre.order.id}`, 30, () => openPaymentPage(args));
  if (!r.locked) throw errors.validation('דף התשלום נפתח כרגע — נסו שוב בעוד רגע');
  return r.value;
}
async function openPaymentPage({ payToken, baseUrl, actor = null, fresh = false }) {
  const found = await orderWithLead('o.pay_token = ?', payToken);
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה');
  if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה');
  if (!(await cardAllowedForOrder(order))) throw errors.validation(CARD_OFF_MSG);
  const c = await creds();
  // One open page per order: a second press (another tab, a spouse with the same
  // link) gets the SAME Cardcom page back instead of a second page for the full
  // balance — two pages completed meant two charges. `fresh` (the customer came
  // back from a failed/cancelled attempt) skips the reuse: that page may be dead.
  // Even a `fresh` request reuses a page opened seconds ago: that is a double press,
  // not a return from a dead page.
  {
    const [open] = await query(
      `SELECT id, page_url FROM cardcom_transactions
        WHERE order_id = ? AND status = 'pending' AND mode = ? AND amount = ? AND page_url IS NOT NULL
          AND created_at > UTC_TIMESTAMP() - INTERVAL ? SECOND
        ORDER BY id DESC LIMIT 1`, [order.id, c.mode, due, fresh ? FRESH_REUSE_SEC : PAGE_REUSE_MIN * 60]);
    if (open) return { txId: open.id, url: open.page_url, amount: due, reused: true };
  }
  const r = await query('INSERT INTO cardcom_transactions (order_id, amount, mode, created_by) VALUES (?,?,?,?)', [order.id, due, c.mode, actor]);
  const txId = r.insertId;
  const back = (state) => `${baseUrl}/pay/${payToken}?r=${state}&t=${txId}`;
  const res = await post('LowProfile/Create', {
    TerminalNumber: c.terminal,
    ApiName: c.apiName,
    Operation: 'ChargeOnly',
    Amount: due,
    ReturnValue: String(txId),
    Language: 'he',
    ISOCoinId: 1,
    SuccessRedirectUrl: back('ok'),
    FailedRedirectUrl: back('fail'),
    CancelRedirectUrl: back('cancel'),
    WebHookUrl: `${baseUrl}/api/v1/cardcom/webhook?t=${txId}`,
    ProductName: String(order.description || `הזמנה ${order.id}`).slice(0, 100),
    // Cardcom issues the invoice with the charge — unless documents are issued by the
    // accounting system (Sumit): then this is a charge only, and the invoice-receipt
    // is issued right after the payment is recorded (settle → invoicing.issueCardDocument).
    ...(invoiceProvider() === 'cardcom' ? { Document: documentFor(lead, productsFor(order, due)) } : {}),
    // The customer picks the number of payments on Cardcom's page, up to this many.
    AdvancedDefinition: { MinNumOfPayments: 1, MaxNumOfPayments: await maxPayments() },
  });
  if (Number(res.ResponseCode) !== 0 || !res.LowProfileId || !res.Url) {
    await query("UPDATE cardcom_transactions SET status = 'failed', response_code = ?, response_desc = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?",
      [Number(res.ResponseCode) || null, String(res.Description || '').slice(0, 255), txId]);
    throw errors.validation(`קארדקום דחה את פתיחת דף התשלום: ${res.Description || res.ResponseCode}`);
  }
  await query('UPDATE cardcom_transactions SET lowprofile_id = ?, page_url = ? WHERE id = ?', [res.LowProfileId, String(res.Url).slice(0, 500), txId]);
  return { txId, url: res.Url, amount: due };
}

// Verify one payment page with Cardcom and, if it was paid, record the payment —
// exactly once. Safe to call any number of times (webhook retries, return page,
// sweep). Returns { status, payment_id?, doc_url? }.
//  - 'paid' is final. 'failed' is re-verified while the page may still be open
//    (RECHECK_FAILED_MS): Cardcom's page lets the customer try another card.
//  - The claim (→ paid), the crm_payments row and the back-link are ONE database
//    transaction: a crash in between can no longer leave "paid" with no payment.
//  - The order row is locked while we write, so two pages of one order settle one
//    after the other and the second one sees the first payment (overpay alert).
export async function settle(txId) {
  const [tx] = await query('SELECT * FROM cardcom_transactions WHERE id = ?', [Number(txId)]);
  if (!tx) return { status: 'unknown' };
  const asIs = { status: tx.status, payment_id: tx.payment_id, doc_url: tx.doc_url };
  if (tx.status === 'paid' || !tx.lowprofile_id) return asIs;
  if (tx.status === 'failed' && Date.now() - new Date(tx.created_at).getTime() > RECHECK_FAILED_MS) return asIs;
  const c = credsFor(tx.mode); // verify against the terminal that opened the page
  if (!c) return asIs;
  const result = await post('LowProfile/GetLpResult', { TerminalNumber: c.terminal, ApiName: c.apiName, LowProfileId: tx.lowprofile_id });
  const status = lpStatus(result, tx.amount);
  const code = Number(result.TranzactionInfo?.ResponseCode ?? result.ResponseCode) || null;
  const desc = String(result.TranzactionInfo?.Description || result.Description || '').slice(0, 255);
  if (status === 'pending') {
    // updated_at = "last asked Cardcom" — the sweep paces itself by it.
    await query("UPDATE cardcom_transactions SET updated_at = UTC_TIMESTAMP() WHERE id = ? AND status <> 'paid'", [tx.id]);
    return asIs;
  }
  if (status === 'failed') {
    await query("UPDATE cardcom_transactions SET status = 'failed', response_code = ?, response_desc = ?, updated_at = UTC_TIMESTAMP() WHERE id = ? AND status IN ('pending','failed')", [code, desc, tx.id]);
    return { status };
  }
  const paid = paidFields(result);
  // When another system issues the documents (Sumit), the page was a charge only: a
  // document TYPE echoed by Cardcom with no document behind it must not be written on
  // the payment — it would read as "already has an invoice" and none would be issued.
  const f = invoiceProvider() === 'cardcom' || paid.doc_number ? paid : { ...paid, doc_type: null, doc_number: null, doc_url: null };
  // What the card was REALLY charged — normally exactly what we asked for.
  const other = status === 'paid_other';
  const charged = other ? round2(result.TranzactionInfo.Amount) : round2(tx.amount);
  const lp = localParts(new Date(), 'Asia/Jerusalem');
  const ymd = `${lp.y}-${String(lp.mo).padStart(2, '0')}-${String(lp.d).padStart(2, '0')}`;
  const done = await withTransaction(async (conn) => {
    // Serialise per order, then claim: only ONE caller flips the row to paid.
    const [[ord]] = await conn.query(
      `SELECT o.amount, COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS paid
         FROM crm_orders o WHERE o.id = ? FOR UPDATE`, [tx.order_id]);
    const [claim] = await conn.query(
      `UPDATE cardcom_transactions SET status = 'paid', amount = ?, tranzaction_id = ?, approval_number = ?, last4 = ?, num_payments = ?,
              doc_type = ?, doc_number = ?, doc_url = ?, response_code = 0, response_desc = ?, updated_at = UTC_TIMESTAMP()
        WHERE id = ? AND status IN ('pending','failed')`,
      [charged, f.tranzaction_id, f.approval_number, f.last4, f.num_payments, f.doc_type, f.doc_number, f.doc_url, desc, tx.id],
    );
    if (!claim.affectedRows) return null;
    const dueBefore = ord ? round2(Number(ord.amount) - Number(ord.paid)) : null;
    const over = dueBefore != null && dueBefore < charged - 0.005;
    const note = `כרטיס אשראי${f.last4 ? ` ••${f.last4}` : ''}${f.num_payments > 1 ? ` · ${f.num_payments} תשלומים` : ''}${tx.mode === 'test' ? ' · בדיקה' : ''}${other ? ` · ⚠ חויב ₪${charged} במקום ₪${round2(tx.amount)} — לבדיקה` : ''}${over ? ' · ⚠ תשלום עודף — לבדיקה' : ''}`;
    const [p] = await conn.query(
      `INSERT INTO crm_payments (order_id, amount, method, paid_on, note, doc_type, doc_number, doc_url, cardcom_tx_id, created_by)
       VALUES (?,?, 'credit', ?,?,?,?,?,?, 'cardcom')`,
      [tx.order_id, charged, ymd, note, f.doc_type, f.doc_number, f.doc_url, tx.id],
    );
    await conn.query('UPDATE cardcom_transactions SET payment_id = ? WHERE id = ?', [p.insertId, tx.id]);
    return { payment_id: p.insertId, over, dueBefore };
  });
  if (!done) {
    const [now] = await query('SELECT status, payment_id, doc_url FROM cardcom_transactions WHERE id = ?', [tx.id]);
    return now;
  }
  if (other) {
    console.error(`[cardcom] AMOUNT MISMATCH order ${tx.order_id}: tx ${tx.id} asked ${tx.amount}, charged ${charged}`);
    import('../monitor/health.js')
      .then((m) => m.alertAdmins(`cardcom_mismatch:${tx.id}`, `סכום חיוב שונה בהזמנה ${tx.order_id}`,
        `בהזמנה ${tx.order_id} ביקשנו לחייב ₪${round2(tx.amount)}, אבל קארדקום מדווח על חיוב מאושר של ₪${charged}.\nהתשלום נרשם לפי הסכום שחויב בפועל. יש לבדוק את העסקה ואת החשבונית בקארדקום.${tx.mode === 'test' ? '\n(סביבת בדיקות)' : ''}`))
      .catch((e) => console.error('[cardcom] mismatch alert:', e.message));
  }
  if (done.over) {
    // The money WAS taken, so it is recorded — but somebody has to refund it.
    console.error(`[cardcom] OVERPAID order ${tx.order_id}: tx ${tx.id} charged ${charged}, only ${done.dueBefore} was due`);
    import('../monitor/health.js')
      .then((m) => m.alertAdmins(`cardcom_overpaid_${tx.order_id}`, `תשלום עודף בהזמנה ${tx.order_id}`,
        `בהזמנה ${tx.order_id} התקבל תשלום בכרטיס על סך ₪${charged}, אבל היתרה לתשלום הייתה ₪${done.dueBefore}.\nכנראה הלקוח שילם פעמיים (שני דפי תשלום). יש לבדוק ולזכות בקארדקום.${tx.mode === 'test' ? '\n(סביבת בדיקות)' : ''}`))
      .catch((e) => console.error('[cardcom] overpaid alert:', e.message));
  }
  if (invoiceProvider() !== 'cardcom' && !f.doc_number) {
    // NOT awaited: the invoice is issued by another system (lock wait + its own call
    // can take most of a minute) and neither Cardcom's webhook nor the customer's
    // return page waits for it. It tells the office itself if it fails, and the sweep
    // below picks up whatever a restart cut short. The customer gets the invoice by email.
    import('./invoicing.js')
      .then((m) => m.issueCardDocumentSoon(done.payment_id, { orderId: tx.order_id, amount: charged, test: tx.mode === 'test' }))
      .catch((e) => console.error(`[invoice] card payment ${done.payment_id}: ${e.message}`));
  }
  return { status: 'paid', payment_id: done.payment_id, doc_url: f.doc_url };
}

// Catch payments whose webhook never arrived, and pages that failed once and were
// then paid: re-check pages opened in the last day. Paced by updated_at (= last time
// we asked Cardcom): every 3 minutes in a page's first hour, every 30 minutes after —
// an abandoned page is no longer polled every minute for 24 hours. `budgetMs` caps
// one run; whatever is left waits for the next one.
export async function sweepPending({ budgetMs = 40_000 } = {}) {
  const rows = await query(
    `SELECT id FROM cardcom_transactions
      WHERE status IN ('pending','failed') AND lowprofile_id IS NOT NULL
        AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY
        AND COALESCE(updated_at, created_at) < UTC_TIMESTAMP() - INTERVAL (CASE WHEN created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR THEN 3 ELSE 30 END) MINUTE
      ORDER BY COALESCE(updated_at, created_at) LIMIT 20`,
  );
  const until = Date.now() + budgetMs;
  for (const r of rows) {
    if (Date.now() > until) break;
    try { await settle(r.id); } catch (e) { console.warn(`[cardcom] sweep tx ${r.id}: ${e.message}`); }
  }
  // Card payments still waiting for the invoice another system issues (it paces itself).
  if (invoiceProvider() !== 'cardcom') {
    try { const { sweepCardInvoices } = await import('./invoicing.js'); await sweepCardInvoices(); } catch (e) { console.warn(`[invoice] sweep: ${e.message}`); }
  }
}

// ── giving the money back to the card (זיכוי) ─────────────────────────────────
// Pure: may this payment's money be returned to the card from this server, and if not,
// why. `p` = the crm_payments row, `tx` = its cardcom_transactions row. Only the whole
// charge is returned, and only on the terminal that took it — the dev database is a
// copy of production's, so a live charge must never be refunded from a test server.
export function refundBlocker(p, tx, modeNow = modeFor()) {
  if (!p || p.method !== 'credit' || !p.cardcom_tx_id) return 'התשלום הזה לא בוצע בכרטיס דרך קארדקום';
  if (p.refund_state === 'done') return 'הכסף כבר הוחזר לכרטיס';
  if (!tx || tx.status !== 'paid' || !(Number(tx.tranzaction_id) > 0)) return 'לא נמצאה עסקת הכרטיס של התשלום הזה';
  if (tx.mode !== modeNow) return 'העסקה בוצעה במסוף אחר של קארדקום (אמיתי / בדיקות) — אי אפשר להחזיר אותה מהשרת הזה';
  if (Math.abs(round2(p.amount) - round2(tx.amount)) >= 0.005) return 'סכום התשלום שונה מסכום העסקה בכרטיס — את ההחזר הזה מבצעים באתר קארדקום';
  return null;
}
export const isCardPayment = (p) => Boolean(p && p.method === 'credit' && p.cardcom_tx_id);

// Pure: may a refund be SENT to Cardcom for a payment in this refund state? After an
// answer that never came ('issuing') the refund may already exist, so it is sent again
// only when a person says they looked in Cardcom and found no refund transaction
// ('checked'). The terminal's "no second refund" setting is not relied on.
export function refundResendBlocker(refundState, checked = false) {
  if (refundState === 'issuing' && !checked) {
    return 'ניסיון קודם להחזיר לכרטיס לא קיבל תשובה מקארדקום, וייתכן שהכסף כבר הוחזר. בדקו באתר קארדקום אם נרשמה עסקת זיכוי, ובחרו בהתאם: ״כבר הוחזר״ או ״לא הוחזר — לשלוח שוב״.';
  }
  return null;
}

// Return the whole charge of one card payment to the card (Transactions/
// RefundByTransactionId). Claimed before Cardcom is called; an answer that never came
// leaves refund_state 'issuing' — the refund may exist, and it is NOT sent again unless
// the caller passes 'checked' (refundResendBlocker). Returns { refund_tx_id }. The
// caller holds the order's lock.
export async function refundCardPayment(paymentId, { actor = null, checked = false } = {}) {
  const id = Number(paymentId);
  const [p] = await query('SELECT id, order_id, amount, method, cardcom_tx_id, refund_state FROM crm_payments WHERE id = ?', [id]);
  const [tx] = p?.cardcom_tx_id ? await query('SELECT id, status, mode, amount, tranzaction_id FROM cardcom_transactions WHERE id = ?', [p.cardcom_tx_id]) : [];
  const why = refundBlocker(p, tx);
  if (why) throw errors.validation(why);
  const c = credsFor(tx.mode);
  if (!c || !c.apiPassword) throw errors.validation('אי אפשר להחזיר לכרטיס מכאן: סיסמת ה-API של קארדקום לא מוגדרת בשרת');
  const stuck = p.refund_state === 'issuing';
  const again = refundResendBlocker(p.refund_state, checked);
  if (again) throw errors.validation(again);
  const claim = await query("UPDATE crm_payments SET refund_state = 'issuing', refund_at = UTC_TIMESTAMP() WHERE id = ? AND (refund_state IS NULL OR refund_state = 'issuing')", [id]);
  if (!claim.affectedRows) throw errors.validation('ההחזר לכרטיס כבר בוצע');
  let res;
  try {
    res = await post('Transactions/RefundByTransactionId', { ApiName: c.apiName, ApiPassword: c.apiPassword, TransactionId: Number(tx.tranzaction_id) });
  } catch (e) {
    console.error(`[cardcom] refund of payment ${id} (transaction ${tx.tranzaction_id}) — outcome unknown: ${e.message}`);
    throw new ApiError(502, 'CARDCOM_UNKNOWN', 'קארדקום לא ענתה ולא ידוע אם הכסף הוחזר לכרטיס. בדקו באתר קארדקום אם נרשמה עסקת זיכוי, ואז בחרו כאן לפי מה שמצאתם. אל תשלחו את ההחזר שוב בלי לבדוק.');
  }
  if (Number(res.ResponseCode) !== 0) {
    // A first attempt that Cardcom refused changed nothing. A refusal on a RETRY may
    // mean "already refunded" (the lost answer was a success) — keep the mark.
    if (!stuck) await query("UPDATE crm_payments SET refund_state = NULL, refund_at = NULL WHERE id = ? AND refund_state = 'issuing'", [id]).catch(() => {});
    throw errors.validation(`קארדקום דחה את ההחזר לכרטיס: ${res.Description || res.ResponseCode}${stuck ? ' — ייתכן שההחזר כבר בוצע בניסיון הקודם: בדקו באתר קארדקום, ואם כן בחרו ״כבר הוחזר״' : ''}`);
  }
  const refundTx = Number(res.NewTranzactionId) || null;
  await query("UPDATE crm_payments SET refund_state = 'done', refund_tx_id = ?, refund_at = UTC_TIMESTAMP(), refund_by = ? WHERE id = ?", [refundTx, actor, id]);
  console.log(`[cardcom] refunded payment ${id} of order ${p.order_id}: transaction ${tx.tranzaction_id} → refund ${refundTx}${tx.mode === 'test' ? ' (test)' : ''}`);
  return { refund_tx_id: refundTx };
}

// Is the order's stored proforma still the request for what is owed NOW? Only while
// the order is open, something is due, and the document asks for exactly that —
// a payment, a changed amount or a cancellation makes it history (issue a new one).
// Pure: order = { status, proforma_number, proforma_amount }, due = current balance.
export function proformaCurrent(order, due) {
  if (!order?.proforma_number || order.status === 'cancelled') return false;
  const d = round2(due);
  return d > 0 && Math.abs(round2(order.proforma_amount) - d) < 0.005;
}

// Issue a proforma (חשבון עסקה) for the order's open balance. Throws a validation
// error when Cardcom refuses; an unanswered request surfaces as CARDCOM_UNKNOWN —
// the document may exist (a second proforma is harmless, but the office should know).
export async function createProformaDocument({ orderId }) {
  const found = await orderWithLead('o.id = ?', Number(orderId));
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה');
  if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה — אין יתרה לחשבון עסקה');
  const c = await creds();
  if (!c.apiPassword) throw errors.validation('חסרה סיסמת API של קארדקום — נדרשת להפקת מסמכים');
  let res;
  try {
    res = await post('Documents/CreateDocument', { ApiName: c.apiName, ApiPassword: c.apiPassword, Document: proformaDocumentFor(lead, order, due) });
  } catch (e) {
    console.error(`[cardcom] proforma outcome unknown for order ${order.id}: ${e.message}`);
    throw new ApiError(502, 'CARDCOM_UNKNOWN', 'קארדקום לא ענה ולא ידוע אם חשבון העסקה הופק. בדקו בקארדקום לפני הפקה חוזרת.');
  }
  if (Number(res.ResponseCode) !== 0 || !res.DocumentNumber) {
    throw errors.validation(`קארדקום דחה את הפקת חשבון העסקה: ${res.Description || res.ResponseCode}`);
  }
  return {
    doc_type: res.DocumentType || PROFORMA_DOC_TYPE, doc_number: Number(res.DocumentNumber), doc_url: res.DocumentUrl || null, amount: due, mode: c.mode,
    // The order exactly as the document describes it — the caller saves the result
    // only if the order still reads this way (it may be edited while Cardcom answers).
    snapshot: { description: order.description, amount: order.amount, items: order.items ?? null, billing: order.billing ?? null },
  };
}

// Issue the invoice for a payment that did NOT go through a card: cash or bank
// transfer. Called BEFORE the payment is recorded, so a refused invoice records nothing.
export async function createManualDocument({ orderId, amount, method, paidOn, reference = null }) {
  const found = await orderWithLead('o.id = ?', Number(orderId));
  if (!found) throw errors.notFound();
  const c = await creds();
  if (!c.apiPassword) throw errors.validation('חסרה סיסמת API של קארדקום — נדרשת להפקת מסמכים');
  const amt = round2(amount);
  const body = { ApiName: c.apiName, ApiPassword: c.apiPassword, Document: documentFor(found.lead, productsFor(found.order, amt)) };
  if (method === 'cash') body.Cash = amt;
  else if (MANUAL_DOC_METHODS[method]) body.CustomFields = [{ TranDate: paidOn, Description: MANUAL_DOC_METHODS[method], asmacta: String(reference || '').slice(0, 30), Sum: amt }];
  else throw errors.validation('חשבונית מופקת כאן רק למזומן, להעברה בנקאית או לביט');
  const res = await post('Documents/CreateDocument', body);
  if (Number(res.ResponseCode) !== 0 || !res.DocumentNumber) {
    throw errors.validation(`קארדקום דחה את הפקת החשבונית: ${res.Description || res.ResponseCode}`);
  }
  return { doc_type: res.DocumentType || DOC_TYPE, doc_number: Number(res.DocumentNumber), doc_url: res.DocumentUrl || null, mode: c.mode };
}
