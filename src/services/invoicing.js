// Customer documents — tax invoice-receipt and proforma — through whichever system
// this server issues them with (services/invoiceProvider.js): Cardcom's documents
// module, or SUMIT (the system the books are kept in; then Cardcom only charges cards).
// Same functions and the same error contract either way, so the routes do not care:
//   a refusal / nothing sent → ApiError (nothing was issued)
//   no / broken answer       → plain Error (the document MAY exist — never retry blindly)
//
// Under Sumit the rules that keep the books honest live here:
//  - every invoice carries OUR reference (docRef, its description line) and is looked up by it before a
//    second attempt, because Sumit itself does not refuse a repeated request;
//  - a failure BEFORE anything is sent is a refusal, never "may exist";
//  - a card charged on a test terminal never gets a real invoice, and a real charge
//    on a server whose Sumit is the test business raises an alert instead;
//  - the invoice of a card payment is issued after the payment page was answered,
//    not while Cardcom and the customer are waiting — and a sweep picks up whatever
//    that background attempt left behind.
import { query, withNamedLock } from '../db/pool.js';
import { errors, ApiError } from '../config/errors.js';
import { emailAllowed } from '../config/sandbox.js';
import { invoiceProvider, PROVIDER_HE } from './invoiceProvider.js';
import {
  orderWithLead, cardcomStatus, MANUAL_DOC_METHODS, refundCardPayment, isCardPayment,
  createManualDocument as cardcomManualDocument, createProformaDocument as cardcomProformaDocument,
} from './cardcom.js';
import { sumitConfigured, sumitMode, sumitInvoiceReceipt, sumitProforma, sumitCancel, SUMIT_DOC_METHODS } from './sumit.js';

// One invoice attempt at a time per ORDER, whoever starts it: the office recording a
// payment with an invoice, the office issuing / retrying one later (api/routes/admin.js),
// or the automatic invoice of a card payment (issueCardDocument below). Without it a
// retry sent while another attempt was still waiting for the provider issued a second
// real invoice.
export const invoiceOrderLock = (orderId) => `crm_invoice_order_${Number(orderId)}`;

// For the UI: who issues documents here, is it usable, test or live, and for which
// payment methods an invoice can be issued from the office.
export async function docsStatus() {
  const provider = invoiceProvider();
  if (provider === 'sumit') {
    return { provider, name: PROVIDER_HE.sumit, configured: sumitConfigured(), mode: sumitMode(), methods: Object.keys(SUMIT_DOC_METHODS) };
  }
  const c = await cardcomStatus();
  return { provider, name: PROVIDER_HE.cardcom, configured: c.configured, mode: c.mode, methods: Object.keys(MANUAL_DOC_METHODS) };
}
export const docMethods = () => (invoiceProvider() === 'sumit' ? SUMIT_DOC_METHODS : MANUAL_DOC_METHODS);
export const docsProviderName = () => PROVIDER_HE[invoiceProvider()];

// What is written on a payment row once its document exists.
export const docColumns = (doc) => [doc.doc_type, doc.doc_number, doc.doc_url, doc.provider || 'cardcom', doc.ext_id || null, doc.mode === 'live' || doc.mode === 'test' ? doc.mode : null];
export const DOC_SET_SQL = 'doc_type = ?, doc_number = ?, doc_url = ?, doc_provider = ?, doc_ext_id = ?, doc_mode = ?';

// After a failed attempt, may the claim on the row be released (so a later attempt
// starts from nothing)? Only when nothing can exist at the provider: the attempt was
// refused / never sent AND the row was not already "may exist" from an earlier one.
// A stuck row is released only when Sumit ITSELF refused — that answer comes after
// the lookup by reference found nothing; a failure before that lookup (Sumit
// unreachable, a restart, missing credentials) says nothing about the earlier attempt.
export const releasable = (e, stuck) => e instanceof ApiError && (!stuck || e.sumitRefused === true);

// OUR reference of a payment's invoice: the description line printed on the document
// ("הזמנה 12477 · תשלום 58"), by which it is found again in Sumit. Pure. Payment ids
// are never reused on production; on dev (ids start over every night) the lookup is
// limited to the document's own date, so yesterday's test document is not taken for today's.
export const docRef = (orderId, paymentId) => `הזמנה ${Number(orderId)} · תשלום ${Number(paymentId)}`;

// The party a Sumit document is made out to. On a server whose database is a copy of
// production (the sandbox), a customer's real address is dropped unless it is on the
// allow-list: no document is e-mailed to a real customer from a test server, and the
// address is not stored in the test business. Pure but for the sandbox's own state.
export function docParty(lead, allowed = emailAllowed) {
  const email = String(lead?.email || '').trim();
  return email && !allowed(email) ? { ...lead, email: '' } : lead;
}

// The payment row behind an invoice: its reference, and the card it was paid with.
async function paymentFacts(paymentId) {
  if (!paymentId) return { ref: null, card: null };
  const [p] = await query('SELECT id, order_id FROM crm_payments WHERE id = ?', [Number(paymentId)]);
  const [t] = await query('SELECT last4, approval_number, num_payments FROM cardcom_transactions WHERE payment_id = ? ORDER BY id DESC LIMIT 1', [Number(paymentId)]);
  return {
    ref: p ? docRef(p.order_id, p.id) : null,
    card: t ? { last4: t.last4, approval: t.approval_number, numPayments: t.num_payments } : null,
  };
}

// The invoice (tax invoice-receipt) of one payment. Under Sumit, `paymentId` — the
// payment row, which exists before its invoice — gives the document its reference;
// `recover` says a previous attempt may already have issued it (Sumit is asked first).
export async function createManualDocument({ orderId, amount, method, paidOn, reference = null, paymentId = null, recover = false }) {
  if (invoiceProvider() !== 'sumit') return cardcomManualDocument({ orderId, amount, method, paidOn, reference });
  let args;
  try {
    if (!SUMIT_DOC_METHODS[method]) throw errors.validation('חשבונית מופקת כאן רק למזומן, להעברה בנקאית, לביט או לכרטיס אשראי');
    const found = await orderWithLead('o.id = ?', Number(orderId));
    if (!found) throw errors.notFound();
    const facts = await paymentFacts(paymentId);
    args = {
      order: found.order, lead: docParty(found.lead), amount, method, paidOn, reference,
      card: method === 'credit' ? facts.card : null, ref: facts.ref, recover: Boolean(recover && facts.ref),
    };
  } catch (e) {
    // Nothing has been sent to Sumit yet — so nothing can exist there.
    if (e instanceof ApiError) throw e;
    throw new ApiError(500, 'INVOICE_NOT_SENT', `החשבונית לא הופקה — שגיאה לפני הפנייה לסאמיט: ${e.message}`);
  }
  return sumitInvoiceReceipt(args);
}

// The proforma (חשבון עסקה) for an order's open balance — same result shape and the
// same snapshot the route saves against, whoever issues it.
export async function createProformaDocument({ orderId }) {
  if (invoiceProvider() !== 'sumit') return cardcomProformaDocument({ orderId });
  const found = await orderWithLead('o.id = ?', Number(orderId));
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה');
  if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה — אין יתרה לחשבון עסקה');
  let doc;
  try {
    doc = await sumitProforma({ order, lead: docParty(lead), due });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error(`[sumit] proforma outcome unknown for order ${order.id}: ${e.message}`);
    throw new ApiError(502, 'CARDCOM_UNKNOWN', 'סאמיט לא ענתה ולא ידוע אם חשבון העסקה הופק. בדקו בסאמיט לפני הפקה חוזרת.');
  }
  return { ...doc, snapshot: { description: order.description, amount: order.amount, items: order.items ?? null, billing: order.billing ?? null } };
}

// ── the invoice of a card payment (Cardcom charged, Sumit issues) ────────────────

// Pure: what to do about the invoice of a card payment, from the mode of the terminal
// that charged it and the mode of this server's Sumit.
//   'issue' — both real, or both test
//   'skip'  — a test charge on a server with the real Sumit: no real invoice, ever
//   'alert' — a REAL charge on a server whose Sumit is the test business
export function cardInvoiceAction(txMode, sumitModeNow) {
  const tx = txMode === 'live' ? 'live' : 'test';
  if (tx === sumitModeNow) return 'issue';
  return tx === 'test' ? 'skip' : 'alert';
}

// A card payment was recorded from a Cardcom page while documents are issued by
// Sumit: Cardcom only charged, so the invoice-receipt is issued here, once. Any
// failure leaves the payment in place (the money WAS taken) and throws — the caller
// tells the office, and the invoice can then be issued from the order card.
// `recover`: take over a row a previous attempt left as "may exist" (Sumit is asked
// for the document first). Returns { doc_number, doc_url } or null (nothing to do).
export async function issueCardDocument(paymentId, { recover = false } = {}) {
  if (invoiceProvider() !== 'sumit') return null;
  const id = Number(paymentId);
  const [own] = await query(
    `SELECT p.order_id, (SELECT t.mode FROM cardcom_transactions t WHERE t.payment_id = p.id ORDER BY t.id DESC LIMIT 1) AS tx_mode
       FROM crm_payments p WHERE p.id = ? AND p.deleted_at IS NULL`, [id]);
  if (!own) return null;
  // Not configured is NOT "nothing to do": a card was charged and no invoice can be issued.
  if (!sumitConfigured()) throw new Error('הפקת המסמכים מוגדרת לסאמיט אבל פרטי החיבור חסרים בשרת (SUMIT_COMPANY_ID / SUMIT_API_KEY)');
  const action = cardInvoiceAction(own.tx_mode, sumitMode());
  if (action === 'skip') {
    console.log(`[invoice] card payment ${id} was a TEST charge — no invoice on the real Sumit business`);
    return null;
  }
  if (action === 'alert') throw new Error('חיוב אמיתי בכרטיס, אבל סאמיט בשרת הזה היא עסק בדיקות — לא הופקה חשבונית');
  // The same lock the office's "issue invoice" / retry takes — one attempt at a time per order.
  // Waits for it: the office may be issuing another invoice of this order right now.
  const r = await withNamedLock(invoiceOrderLock(own.order_id), 30, async () => {
    const [p] = await query("SELECT id, order_id, amount, method, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, doc_type, doc_number FROM crm_payments WHERE id = ? AND deleted_at IS NULL", [id]);
    if (!p || p.doc_number) return null;
    const stuck = p.doc_type === 'issuing';
    if (p.doc_type && !(stuck && recover)) return null;
    if (!stuck) {
      const claim = await query("UPDATE crm_payments SET doc_type = 'issuing' WHERE id = ? AND doc_type IS NULL AND doc_number IS NULL", [id]);
      if (!claim.affectedRows) return null;
    }
    let doc;
    try {
      doc = await createManualDocument({ orderId: p.order_id, amount: Number(p.amount), method: 'credit', paidOn: p.paid_on, paymentId: id, recover: stuck });
    } catch (e) {
      // Refused / never sent → nothing exists: release the claim so it can be issued. No
      // answer → it may exist: keep the claim ("חשבונית לא הושלמה" on the order card).
      if (releasable(e, stuck)) await query("UPDATE crm_payments SET doc_type = NULL WHERE id = ? AND doc_type = 'issuing'", [id]).catch(() => {});
      throw e;
    }
    await query(`UPDATE crm_payments SET ${DOC_SET_SQL} WHERE id = ?`, [...docColumns(doc), id]);
    await query('UPDATE cardcom_transactions SET doc_type = ?, doc_number = ?, doc_url = ? WHERE payment_id = ?', [doc.doc_type, doc.doc_number, doc.doc_url, id]).catch(() => {});
    return doc;
  });
  // Still busy after the wait: the money was taken and no invoice was attempted — the
  // caller must hear it (its "invoice missing" alert), never a quiet "nothing to do".
  if (!r.locked) throw new Error(`invoice lock of order ${own.order_id} busy — no invoice issued for card payment ${id}`);
  return r.value;
}

// How many times Sumit itself REFUSED each card payment's invoice in this process — a
// payment it keeps refusing is not asked about every few minutes for two days (calls
// are metered). Only real refusals count: an attempt that never reached Sumit (it was
// down, the order was busy) must not use up the payment's chances.
const refusals = new Map();
const MAX_REFUSALS = 3;
export const gaveUp = (paymentId) => (refusals.get(Number(paymentId)) || 0) >= MAX_REFUSALS;

// issueCardDocument for callers that must not wait and must not fail (the Cardcom
// webhook, the customer's return page, the sweep): never throws; a failure is logged
// and the office is told once per payment.
export async function issueCardDocumentSoon(paymentId, { orderId = null, amount = null, test = false, recover = false } = {}) {
  const id = Number(paymentId);
  try {
    return await issueCardDocument(id, { recover });
  } catch (e) {
    if (e?.sumitRefused) refusals.set(id, (refusals.get(id) || 0) + 1);
    console.error(`[invoice] card payment ${id}${orderId ? ` (order ${orderId})` : ''} has NO invoice: ${e.message}`);
    try {
      const m = await import('../monitor/health.js');
      await m.alertAdmins(`invoice_missing:${id}`, `תשלום בכרטיס ללא חשבונית${orderId ? ` — הזמנה ${orderId}` : ''}`,
        `התקבל תשלום בכרטיס${amount != null ? ` על סך ₪${amount}` : ''}${orderId ? ` בהזמנה ${orderId}` : ''}, אבל הפקת החשבונית נכשלה:\n${e.message}\n\nהתשלום נרשם. יש להפיק את החשבונית מכרטיס ההזמנה (״הפק חשבונית״), אחרי בדיקה בסאמיט שלא הופקה כבר.${test ? '\n(סביבת בדיקות)' : ''}`);
    } catch (e2) { console.error('[invoice] missing-invoice alert:', e2.message); }
    return null;
  }
}

// Pure: of the candidate rows, the ones a sweep should really try.
export function sweepPick(rows, sumitModeNow, isGivenUp = gaveUp) {
  // 'alert' rows (a real charge on a test Sumit) raised their alert when the payment was
  // recorded; trying them again every run would only keep the rows behind them waiting.
  return (rows || []).filter((r) => !isGivenUp(r.id) && cardInvoiceAction(r.mode, sumitModeNow) === 'issue');
}

// Card payments of the last two days that still have no invoice — the background
// attempt died with the process, was refused, or got no answer. Runs from the minute
// loop's Cardcom sweep, at most every 10 minutes, a few rows at a time.
let lastSweepAt = 0;
export async function sweepCardInvoices({ everyMs = 10 * 60_000, now = Date.now() } = {}) {
  if (invoiceProvider() !== 'sumit' || !sumitConfigured()) return;
  if (now - lastSweepAt < everyMs) return;
  lastSweepAt = now;
  // One row per payment (a payment may have more than one page row), and more rows
  // than one run handles: payments that are skipped — given up on, or test charges on
  // the real Sumit — must not fill the run and hide the ones behind them.
  const rows = await query(
    `SELECT p.id, p.order_id, p.amount,
            (SELECT t.mode FROM cardcom_transactions t WHERE t.payment_id = p.id ORDER BY t.id DESC LIMIT 1) AS mode
       FROM crm_payments p
      WHERE p.deleted_at IS NULL AND p.method = 'credit' AND p.cardcom_tx_id IS NOT NULL AND p.doc_number IS NULL
        AND (p.doc_type IS NULL OR p.doc_type = 'issuing')
        AND p.created_at < UTC_TIMESTAMP() - INTERVAL 3 MINUTE
        AND p.created_at > UTC_TIMESTAMP() - INTERVAL 2 DAY
      ORDER BY p.id LIMIT 200`);
  let tried = 0;
  for (const r of sweepPick(rows, sumitMode())) {
    if (tried >= 5) break;
    tried += 1;
    await issueCardDocumentSoon(r.id, { orderId: r.order_id, amount: Number(r.amount), test: r.mode === 'test', recover: true });
  }
}

// ── cancelling an invoice (חשבונית זיכוי) ───────────────────────────────────────
// Pure: may this payment's invoice be cancelled from here, and if not, why.
export function cancelBlocker(p, provider, modeNow = sumitMode()) {
  if (!p) return 'התשלום לא נמצא';
  if (p.credit_state === 'done') return 'החשבונית הזאת כבר בוטלה';
  if (!p.doc_number) return 'לתשלום הזה אין חשבונית';
  if (p.doc_provider !== 'sumit' || !p.doc_ext_id) return 'ביטול מכאן אפשרי רק לחשבונית שהופקה בסאמיט — את החשבונית הזאת מבטלים במערכת שהפיקה אותה';
  if (provider !== 'sumit') return 'השרת הזה אינו מפיק מסמכים בסאמיט';
  // A document of the other Sumit business (the dev database is a copy of production's):
  // its id means nothing — or something else — in this server's business.
  if ((p.doc_mode || 'live') !== modeNow) return 'החשבונית הזאת הופקה בעסק אחר בסאמיט (אמיתי / בדיקות) — אי אפשר לבטל אותה מהשרת הזה';
  return null;
}

// Cancel the invoice of one payment: Sumit issues the credit document, and the payment
// leaves the order (soft-deleted — the order's balance grows back). One at a time per
// order; claimed before Sumit is called, because Sumit would issue a second credit for
// a second request.
// The money: for a card payment taken through Cardcom the caller must say what happens
// to it — `refund` 'card' returns the whole charge to the card (cardcom.js
// refundCardPayment) BEFORE the credit document is asked for, 'none' leaves the money
// alone (returned another way, or not at all). A refund that went through is never
// repeated: a later retry of a credit that failed skips it.
// After a refund whose answer was lost (refund_state 'issuing') the caller must have
// looked in Cardcom: 'already' records that the refund is there (nothing is sent),
// 'card' + refundChecked says it is not and sends it again.
// Any failure after the money moved carries e.refund = { tx_id, how } so the route
// can write it to the action log.
// Returns { doc_number, doc_url, refunded, refund_tx_id }.
export async function cancelPaymentInvoice(paymentId, { reason = null, actor = null, refund = null, refundChecked = false } = {}) {
  const id = Number(paymentId);
  const [own] = await query('SELECT order_id FROM crm_payments WHERE id = ?', [id]);
  if (!own) throw errors.notFound();
  const r = await withNamedLock(invoiceOrderLock(own.order_id), 0, async () => {
    const [p] = await query("SELECT id, order_id, method, cardcom_tx_id, refund_state, refund_tx_id, doc_number, doc_provider, doc_ext_id, doc_mode, credit_state, deleted_at, DATE_FORMAT(DATE_SUB(credit_at, INTERVAL 1 DAY), '%Y-%m-%d') AS credit_since FROM crm_payments WHERE id = ?", [id]);
    const why = cancelBlocker(p, invoiceProvider());
    if (why) throw errors.validation(why);
    if (p.deleted_at && p.credit_state !== 'issuing') throw errors.validation('התשלום הזה נמחק');
    const stuck = p.credit_state === 'issuing';
    // The money first: if Cardcom refuses, nothing was cancelled.
    let refunded = p.refund_state === 'done';
    let refundTx = p.refund_tx_id || null;
    let movedNow = null; // 'card' = refunded in this request, 'already' = recorded as found in Cardcom
    if (isCardPayment(p) && !refunded) {
      const lost = p.refund_state === 'issuing';
      if (refund === 'already' && !lost) throw errors.validation('אין ניסיון החזר קודם שממתין לבדיקה');
      if (refund !== 'card' && refund !== 'none' && refund !== 'already') throw errors.validation('בחרו מה קורה עם הכסף: החזר לכרטיס או ללא החזר לכרטיס');
      if (refund === 'card') { refundTx = (await refundCardPayment(id, { actor, checked: Boolean(refundChecked) })).refund_tx_id; refunded = true; movedNow = 'card'; }
      if (refund === 'already') {
        await query("UPDATE crm_payments SET refund_state = 'done', refund_at = UTC_TIMESTAMP(), refund_by = ? WHERE id = ? AND refund_state = 'issuing'", [actor, id]);
        refunded = true; movedNow = 'already';
      }
    }
    // From here on the money may already be back on the card: say so with any failure,
    // and mark a failure of THIS request's refund so it reaches the action log.
    const withRefundNote = (e) => {
      if (movedNow && e && typeof e === 'object') e.refund = { tx_id: refundTx, how: movedNow };
      if (refunded && e instanceof ApiError && !e.refundNoted) { e.refundNoted = true; e.message = `${e.message} · שימו לב: הכסף כבר הוחזר לכרטיס — יש להשלים את ביטול החשבונית.`; }
      return e;
    };
    try {
    if (!stuck) {
      // credit_at = when the cancel was first attempted (a retry looks for the credit from that day on)
      const claim = await query("UPDATE crm_payments SET credit_state = 'issuing', credit_at = UTC_TIMESTAMP() WHERE id = ? AND credit_state IS NULL", [id]);
      if (!claim.affectedRows) throw withRefundNote(errors.validation('ביטול החשבונית כבר מתבצע'));
    }
    let doc;
    try {
      doc = await sumitCancel({ extId: p.doc_ext_id, ref: docRef(p.order_id, p.id), recover: stuck, reason, since: stuck ? p.credit_since : null });
    } catch (e) {
      if (e instanceof ApiError) { if (releasable(e, stuck)) await query("UPDATE crm_payments SET credit_state = NULL, credit_at = NULL WHERE id = ? AND credit_state = 'issuing'", [id]).catch(() => {}); throw withRefundNote(e); }
      console.error(`[sumit] cancel of invoice ${p.doc_number} (payment ${id}) — outcome unknown: ${e.message}`);
      throw withRefundNote(new ApiError(502, 'CARDCOM_UNKNOWN', 'סאמיט לא ענתה ולא ידוע אם חשבונית הזיכוי הופקה. לחצו שוב על ״בטל חשבונית״ — המערכת תבדוק בסאמיט לפני שתנסה שוב.'));
    }
    await query(
      `UPDATE crm_payments SET credit_state = 'done', credit_doc_number = ?, credit_doc_url = ?, credit_doc_ext_id = ?, credit_at = UTC_TIMESTAMP(),
              credit_reason = ?, credit_by = ?, deleted_at = COALESCE(deleted_at, UTC_TIMESTAMP()) WHERE id = ?`,
      [doc.doc_number, doc.doc_url, doc.ext_id, String(reason || '').trim().slice(0, 255) || null, actor, id]);
    return { doc_number: doc.doc_number, doc_url: doc.doc_url, invoice_number: p.doc_number, mode: doc.mode, refunded, refund_tx_id: refundTx };
    } catch (e) { throw withRefundNote(e); } // also a database error after the refund
  });
  if (!r.locked) throw errors.validation('פעולה אחרת על החשבוניות של ההזמנה הזאת מתבצעת כרגע — נסו שוב בעוד רגע');
  return r.value;
}
