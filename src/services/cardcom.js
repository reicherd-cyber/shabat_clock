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
import { query } from '../db/pool.js';
import { errors } from '../config/errors.js';
import { localParts } from './time.js';

const API = 'https://secure.cardcom.solutions/api/v11/';
// GetLpResult codes that mean "the customer has not finished yet" (not a failure).
const PENDING_CODES = new Set([5117, 5118, 5119]);
export const DOC_TYPE = 'TaxInvoiceAndReceipt'; // חשבונית מס-קבלה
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
  const doc = { DocumentTypeToCreate: DOC_TYPE, Name: String(lead.name || 'לקוח').slice(0, 100), Products: products, IsSendByEmail: Boolean(email) };
  if (email) doc.Email = email;
  if (lead.tax_id) doc.TaxId = String(lead.tax_id).replace(/\D/g, '').slice(0, 9);
  if (lead.city) doc.City = String(lead.city).slice(0, 60);
  const mobile = String(lead.phone || '').split(',')[0].replace(/[^\d+]/g, '');
  if (mobile) doc.Mobile = mobile.slice(0, 15);
  return doc;
}

// Classify a GetLpResult answer: 'paid' | 'pending' | 'failed'. Paid needs BOTH the
// page result and the card transaction itself to be 0 — and the amount to match.
export function lpStatus(result, expectedAmount) {
  const code = Number(result?.ResponseCode);
  if (PENDING_CODES.has(code)) return 'pending';
  const t = result?.TranzactionInfo;
  if (code === 0 && t && Number(t.ResponseCode) === 0 && Number(t.TranzactionId) > 0) {
    return Math.abs(round2(t.Amount) - round2(expectedAmount)) < 0.005 ? 'paid' : 'failed';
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
// For the UI: is Cardcom usable, and in which mode.
export async function cardcomStatus() {
  const mode = await cardcomMode();
  return { configured: Boolean(credsFor(mode)), mode };
}

// ── orders ────────────────────────────────────────────────────────────────────

const ORDER_SQL = `SELECT o.id, o.lead_id, o.description, o.amount, o.status, o.items, o.pay_token,
    COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS paid
  FROM crm_orders o WHERE o.deleted_at IS NULL AND `;
const LEAD_SQL = 'SELECT id, name, phone, email, city, tax_id, user_id FROM crm_leads WHERE id = ?';

export async function orderWithLead(where, param) {
  const [order] = await query(`${ORDER_SQL}${where}`, [param]);
  if (!order) return null;
  const [lead] = await query(LEAD_SQL, [order.lead_id]);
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
export async function createPaymentPage({ payToken, baseUrl, actor = null }) {
  const found = await orderWithLead('o.pay_token = ?', payToken);
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה');
  if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה');
  const c = await creds();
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
    Document: documentFor(lead, productsFor(order, due)),
  });
  if (Number(res.ResponseCode) !== 0 || !res.LowProfileId || !res.Url) {
    await query("UPDATE cardcom_transactions SET status = 'failed', response_code = ?, response_desc = ?, updated_at = UTC_TIMESTAMP() WHERE id = ?",
      [Number(res.ResponseCode) || null, String(res.Description || '').slice(0, 255), txId]);
    throw errors.validation(`קארדקום דחה את פתיחת דף התשלום: ${res.Description || res.ResponseCode}`);
  }
  await query('UPDATE cardcom_transactions SET lowprofile_id = ? WHERE id = ?', [res.LowProfileId, txId]);
  return { txId, url: res.Url, amount: due };
}

// Verify one payment page with Cardcom and, if it was paid, record the payment —
// exactly once. Safe to call any number of times (webhook retries, return page,
// sweep). Returns { status, payment_id?, doc_url? }.
export async function settle(txId) {
  const [tx] = await query('SELECT * FROM cardcom_transactions WHERE id = ?', [Number(txId)]);
  if (!tx) return { status: 'unknown' };
  if (tx.status !== 'pending') return { status: tx.status, payment_id: tx.payment_id, doc_url: tx.doc_url };
  if (!tx.lowprofile_id) return { status: 'pending' };
  const c = credsFor(tx.mode); // verify against the terminal that opened the page
  if (!c) return { status: 'pending' };
  const result = await post('LowProfile/GetLpResult', { TerminalNumber: c.terminal, ApiName: c.apiName, LowProfileId: tx.lowprofile_id });
  const status = lpStatus(result, tx.amount);
  if (status === 'pending') return { status };
  const code = Number(result.TranzactionInfo?.ResponseCode ?? result.ResponseCode) || null;
  const desc = String(result.TranzactionInfo?.Description || result.Description || '').slice(0, 255);
  if (status === 'failed') {
    await query("UPDATE cardcom_transactions SET status = 'failed', response_code = ?, response_desc = ?, updated_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'pending'", [code, desc, tx.id]);
    return { status };
  }
  const f = paidFields(result);
  // Claim the row: only ONE caller flips pending → paid and goes on to write the payment.
  const claim = await query(
    `UPDATE cardcom_transactions SET status = 'paid', tranzaction_id = ?, approval_number = ?, last4 = ?, num_payments = ?,
            doc_type = ?, doc_number = ?, doc_url = ?, response_code = 0, response_desc = ?, updated_at = UTC_TIMESTAMP()
      WHERE id = ? AND status = 'pending'`,
    [f.tranzaction_id, f.approval_number, f.last4, f.num_payments, f.doc_type, f.doc_number, f.doc_url, desc, tx.id],
  );
  if (!claim.affectedRows) {
    const [now] = await query('SELECT status, payment_id, doc_url FROM cardcom_transactions WHERE id = ?', [tx.id]);
    return now;
  }
  const lp = localParts(new Date(), 'Asia/Jerusalem');
  const ymd = `${lp.y}-${String(lp.mo).padStart(2, '0')}-${String(lp.d).padStart(2, '0')}`;
  const note = `כרטיס אשראי${f.last4 ? ` ••${f.last4}` : ''}${f.num_payments > 1 ? ` · ${f.num_payments} תשלומים` : ''}${tx.mode === 'test' ? ' · בדיקה' : ''}`;
  const p = await query(
    `INSERT INTO crm_payments (order_id, amount, method, paid_on, note, doc_type, doc_number, doc_url, cardcom_tx_id, created_by)
     VALUES (?,?, 'credit', ?,?,?,?,?,?, 'cardcom')`,
    [tx.order_id, tx.amount, ymd, note, f.doc_type, f.doc_number, f.doc_url, tx.id],
  );
  await query('UPDATE cardcom_transactions SET payment_id = ? WHERE id = ?', [p.insertId, tx.id]);
  return { status: 'paid', payment_id: p.insertId, doc_url: f.doc_url };
}

// Catch payments whose webhook never arrived: re-check pages opened in the last day.
export async function sweepPending() {
  const rows = await query(
    "SELECT id FROM cardcom_transactions WHERE status = 'pending' AND lowprofile_id IS NOT NULL AND created_at > UTC_TIMESTAMP() - INTERVAL 1 DAY AND created_at < UTC_TIMESTAMP() - INTERVAL 3 MINUTE ORDER BY id LIMIT 20",
  );
  for (const r of rows) {
    try { await settle(r.id); } catch (e) { console.warn(`[cardcom] sweep tx ${r.id}: ${e.message}`); }
  }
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
