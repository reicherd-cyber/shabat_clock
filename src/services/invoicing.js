// Customer documents — tax invoice-receipt and proforma — through whichever system
// this server issues them with (services/invoiceProvider.js): Cardcom's documents
// module, or Rivhit Online (the accounting software; then Cardcom only charges cards).
// Same functions and the same error contract either way, so the routes do not care:
//   a refusal           → ApiError (nothing was issued)
//   no / broken answer  → plain Error (the document MAY exist — never retry blindly)
import { query, withNamedLock } from '../db/pool.js';
import { errors, ApiError } from '../config/errors.js';
import { invoiceProvider, PROVIDER_HE } from './invoiceProvider.js';
import {
  orderWithLead, cardcomStatus, MANUAL_DOC_METHODS,
  createManualDocument as cardcomManualDocument, createProformaDocument as cardcomProformaDocument,
} from './cardcom.js';
import { rivhitConfigured, rivhitMode, rivhitIsDemo, rivhitInvoiceReceipt, rivhitProforma, RIVHIT_DOC_METHODS } from './rivhit.js';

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
  if (provider === 'rivhit') {
    return { provider, name: PROVIDER_HE.rivhit, configured: rivhitConfigured(), mode: rivhitMode(), methods: Object.keys(RIVHIT_DOC_METHODS) };
  }
  const c = await cardcomStatus();
  return { provider, name: PROVIDER_HE.cardcom, configured: c.configured, mode: c.mode, methods: Object.keys(MANUAL_DOC_METHODS) };
}
export const docMethods = () => (invoiceProvider() === 'rivhit' ? RIVHIT_DOC_METHODS : MANUAL_DOC_METHODS);
export const docsProviderName = () => PROVIDER_HE[invoiceProvider()];

// A request key Rivhit performs only once. The demo company is shared and the dev
// database restarts its ids every night, so there the key is unique per call.
const requestRef = (kind, id) => (rivhitIsDemo() ? `zdemo-${kind}-${id}-${Date.now()}` : `zimna-${kind}-${id}`);

// The card behind a payment recorded from a Cardcom page (for the receipt line).
async function cardOf(paymentId) {
  if (!paymentId) return null;
  const [t] = await query('SELECT last4, approval_number, num_payments FROM cardcom_transactions WHERE payment_id = ? ORDER BY id DESC LIMIT 1', [Number(paymentId)]);
  return t ? { last4: t.last4, approval: t.approval_number, numPayments: t.num_payments } : null;
}

// The invoice (tax invoice-receipt) of one payment. `paymentId` — when the payment row
// already exists — makes a repeated request harmless on Rivhit.
export async function createManualDocument({ orderId, amount, method, paidOn, reference = null, paymentId = null }) {
  if (invoiceProvider() !== 'rivhit') return cardcomManualDocument({ orderId, amount, method, paidOn, reference });
  if (!RIVHIT_DOC_METHODS[method]) throw errors.validation('חשבונית מופקת כאן רק למזומן, להעברה בנקאית, לביט או לכרטיס אשראי');
  const found = await orderWithLead('o.id = ?', Number(orderId));
  if (!found) throw errors.notFound();
  return rivhitInvoiceReceipt({
    order: found.order, lead: found.lead, amount, method, paidOn, reference,
    card: method === 'credit' ? await cardOf(paymentId) : null,
    requestRef: paymentId ? requestRef('pay', paymentId) : null,
  });
}

// The proforma (חשבון עסקה) for an order's open balance — same result shape and the
// same snapshot the route saves against, whoever issues it.
export async function createProformaDocument({ orderId }) {
  if (invoiceProvider() !== 'rivhit') return cardcomProformaDocument({ orderId });
  const found = await orderWithLead('o.id = ?', Number(orderId));
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה');
  if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה — אין יתרה לחשבון עסקה');
  let doc;
  try {
    doc = await rivhitProforma({ order, lead, due });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error(`[rivhit] proforma outcome unknown for order ${order.id}: ${e.message}`);
    throw new ApiError(502, 'CARDCOM_UNKNOWN', 'ריווחית לא ענתה ולא ידוע אם חשבון העסקה הופק. בדקו בריווחית לפני הפקה חוזרת.');
  }
  return { ...doc, snapshot: { description: order.description, amount: order.amount, items: order.items ?? null, billing: order.billing ?? null } };
}

// A card payment was recorded from a Cardcom page while documents are issued by
// Rivhit: Cardcom only charged, so the invoice-receipt is issued here, once. Called
// right after the payment is written; any failure leaves the payment in place (the
// money WAS taken) and tells the office — the invoice can then be issued from the
// order card. Returns { doc_number, doc_url } or null.
export async function issueCardDocument(paymentId) {
  if (invoiceProvider() !== 'rivhit' || !rivhitConfigured()) return null;
  const id = Number(paymentId);
  const [own] = await query('SELECT order_id FROM crm_payments WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!own) return null;
  // The same lock the office's "issue invoice" / retry takes — one attempt at a time per order.
  // Waits for it: the office may be issuing another invoice of this order right now.
  const r = await withNamedLock(invoiceOrderLock(own.order_id), 30, async () => {
    const [p] = await query("SELECT id, order_id, amount, method, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, doc_type, doc_number FROM crm_payments WHERE id = ? AND deleted_at IS NULL", [id]);
    if (!p || p.doc_number || p.doc_type) return null;
    const claim = await query("UPDATE crm_payments SET doc_type = 'issuing' WHERE id = ? AND doc_type IS NULL AND doc_number IS NULL", [id]);
    if (!claim.affectedRows) return null;
    let doc;
    try {
      doc = await createManualDocument({ orderId: p.order_id, amount: Number(p.amount), method: 'credit', paidOn: p.paid_on, paymentId: id });
    } catch (e) {
      // Refused → nothing exists: release the claim so the office can issue it. No
      // answer → it may exist: keep the claim ("חשבונית לא הושלמה" on the order card).
      if (e instanceof ApiError) await query("UPDATE crm_payments SET doc_type = NULL WHERE id = ? AND doc_type = 'issuing'", [id]).catch(() => {});
      throw e;
    }
    await query('UPDATE crm_payments SET doc_type = ?, doc_number = ?, doc_url = ? WHERE id = ?', [doc.doc_type, doc.doc_number, doc.doc_url, id]);
    await query('UPDATE cardcom_transactions SET doc_type = ?, doc_number = ?, doc_url = ? WHERE payment_id = ?', [doc.doc_type, doc.doc_number, doc.doc_url, id]).catch(() => {});
    return doc;
  });
  // Still busy after the wait: the money was taken and no invoice was attempted — the
  // caller must hear it (its "invoice missing" alert), never a quiet "nothing to do".
  if (!r.locked) throw new Error(`invoice lock of order ${own.order_id} busy — no invoice issued for card payment ${id}`);
  return r.value;
}
