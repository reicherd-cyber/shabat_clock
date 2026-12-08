// Rivhit Online (ריווחית) — the accounting software behind the business: every
// customer document issued here is a posting in the books (double entry), so the
// accountant gets a closed system instead of a pile of papers.
// API: POST https://api.rivhit.co.il/online/RivhitOnlineAPI.svc/<Operation>, JSON body
// carrying api_token (docs: rivhit-api.readme.io). Verified against Rivhit's public
// demo company on 2026-12-08: with price_include_vat the item price_nis is the gross
// price; a repeated request_reference answers -107 REQUEST_ALREADY_PROCESSED.
//
// Document / payment TYPE NUMBERS are defined per Rivhit company (Document.TypeList,
// Payment.TypeList) — they are settings here (rivhit.*), defaulting to the stock ones.
import { errors } from '../config/errors.js';
import { getSetting } from './settings.js';
import { productsFor } from './cardcom.js';

const BASE = 'https://api.rivhit.co.il/online/RivhitOnlineAPI.svc/';
// Rivhit's published test company (shared by everyone who reads their docs): documents
// created there are throw-away, and NO real customer detail may ever be sent to it.
export const RIVHIT_DEMO_TOKEN = 'DECD03E5-E35C-41E8-84F7-FBA2FB483928';
const ALREADY_PROCESSED = -107;

const token = (env = process.env) => String(env.RIVHIT_API_TOKEN || '').trim();
export const rivhitConfigured = (env = process.env) => Boolean(token(env));
export const rivhitIsDemo = (env = process.env) => token(env).toUpperCase() === RIVHIT_DEMO_TOKEN;
export const rivhitMode = (env = process.env) => (rivhitIsDemo(env) ? 'test' : 'live');
const round2 = (n) => Math.round(Number(n) * 100) / 100;

// One API call. A refusal (error_code ≠ 0) is a validation error carrying Rivhit's own
// Hebrew message; no answer / a broken answer / "already processed" is a plain Error —
// the document may exist, so callers must treat it as outcome unknown.
export async function rivhit(op, body = {}) {
  if (!rivhitConfigured()) throw errors.validation('ריווחית לא מוגדרת בשרת (חסר RIVHIT_API_TOKEN)');
  const res = await fetch(BASE + op, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_token: token(), ...body }), signal: AbortSignal.timeout(25_000),
  });
  const j = await res.json().catch(() => null);
  if (!j || typeof j.error_code !== 'number') throw new Error(`Rivhit ${op}: HTTP ${res.status}`);
  if (j.error_code === ALREADY_PROCESSED) throw new Error(`Rivhit ${op}: request already processed (${body.request_reference || ''})`);
  if (j.error_code !== 0) throw errors.validation(`ריווחית דחתה את הבקשה: ${j.client_message || j.debug_message || j.error_code}`);
  return j.data;
}

// ── pure builders (unit-tested) ───────────────────────────────────────────────

// The customer on the document. Matched in Rivhit by OUR key (acc_ref = Z<sales card id>)
// and created on first use, so one person is one account card there. In the demo
// company nothing that identifies a real person leaves this server.
export function rivhitCustomer(lead, { demo = false } = {}) {
  const base = { customer_id: 0, find_by_acc_ref: true, create_customer: true };
  if (demo) return { ...base, acc_ref: `ZDEMO-${lead?.id ?? 0}`, last_name: 'לקוח בדיקה', first_name: '' };
  const c = { ...base, acc_ref: `Z${lead?.id ?? 0}`, last_name: String(lead?.name || 'לקוח').slice(0, 50), first_name: '' };
  const idn = String(lead?.tax_id || '').replace(/\D/g, '');
  if (idn) c.id_number = Number(idn.slice(0, 9));
  const phone = String(lead?.phone || '').split(',')[0].replace(/[^\d+]/g, '');
  if (phone) c.phone = phone.slice(0, 15);
  if (lead?.city) c.city = String(lead.city).slice(0, 50);
  if (lead?.address) c.address = String(lead.address).slice(0, 50);
  return c;
}

// Document lines for `amount` of `order` — the same lines an invoice has always had
// here (whole order → the catalog lines, part → one on-account line), prices gross.
export function rivhitItems(order, amount) {
  return productsFor(order, amount).map((p) => ({ description: String(p.Description).slice(0, 250), quantity: p.Quantity, price_nis: round2(p.UnitCost) }));
}

// How the money came in, as a Rivhit payment row. `types` = the company's payment type
// numbers. Card: last 4 digits + the clearing approval; transfer: its reference.
export function rivhitPayment(method, amount, types, { reference = null, last4 = null, approval = null, numPayments = 1 } = {}) {
  const amt = round2(amount);
  const type = types[method];
  if (!type) throw errors.validation('אמצעי התשלום הזה אינו מוגדר להפקת חשבונית בריווחית');
  const row = { payment_type: Number(type), amount_nis: amt };
  if (method === 'credit') {
    row.description = 'כרטיס אשראי';
    if (last4) row.bank_account_number = String(last4).slice(-4);
    const voucher = Number(String(approval || '').replace(/\D/g, '').slice(0, 9));
    if (voucher) row.check_number = voucher;
    row.number_of_payments = Math.max(1, Number(numPayments) || 1);
  } else if (method === 'transfer') {
    row.description = 'העברה בנקאית';
    const ref = Number(String(reference || '').replace(/\D/g, '').slice(0, 9));
    if (ref) row.check_number = ref;
  } else {
    row.description = method === 'cash' ? 'מזומן' : method === 'bit' ? 'ביט' : String(method);
  }
  return row;
}

// ── settings ──────────────────────────────────────────────────────────────────
const num = async (key, dflt) => { const n = Number(String(await getSetting(key, '')).trim()); return Number.isInteger(n) && n > 0 ? n : dflt; };
export async function rivhitTypes() {
  return {
    invoiceReceipt: await num('rivhit.doc_invoice_receipt', 2), // חשבונית מס קבלה
    proforma: await num('rivhit.doc_proforma', 6), // the pre-payment document — set to the company's חשבון עסקה type
    pay: {
      cash: await num('rivhit.pay_cash', 2), transfer: await num('rivhit.pay_transfer', 9),
      bit: await num('rivhit.pay_bit', 10), credit: await num('rivhit.pay_credit', 12),
    },
  };
}
// Payment methods an invoice can be issued for here.
export const RIVHIT_DOC_METHODS = { cash: 'מזומן', transfer: 'העברה בנקאית', bit: 'ביט', credit: 'כרטיס אשראי' };

// ── documents ─────────────────────────────────────────────────────────────────
const result = (data, fallbackType) => ({
  doc_type: fallbackType, doc_number: Number(data?.document_number) || null, doc_url: data?.document_link || null,
  mode: rivhitMode(), provider: 'rivhit', rivhit_customer_id: data?.customer_id || null,
});

// Tax invoice-receipt for one payment. `requestRef` makes the request safe to repeat:
// Rivhit performs a given reference once.
export async function rivhitInvoiceReceipt({ order, lead, amount, method, paidOn = null, reference = null, card = null, requestRef = null }) {
  const demo = rivhitIsDemo();
  const types = await rivhitTypes();
  const email = demo ? '' : String(lead?.email || '').trim();
  const body = {
    document_type: types.invoiceReceipt, ...rivhitCustomer(lead, { demo }),
    price_include_vat: true, items: rivhitItems(order, amount),
    payments: [rivhitPayment(method, amount, types.pay, { reference, ...(card || {}) })],
    comments: `הזמנה ${order.id}`,
  };
  if (paidOn) { const [y, m, d] = String(paidOn).slice(0, 10).split('-'); if (y && m && d) body.issue_date = `${d}/${m}/${y}`; }
  if (email) { body.send_mail = true; body.email_to = email; }
  if (requestRef) { body.request_reference = String(requestRef).slice(0, 60); body.prevent_duplicates = true; }
  const data = await rivhit('Document.New', body);
  if (!data?.document_number) throw new Error('Rivhit Document.New: no document number in the answer');
  return result(data, 'TaxInvoiceAndReceipt');
}

// The pre-payment document (חשבון עסקה) for what is still due. Never e-mailed by
// Rivhit — the office sends it when it chooses.
export async function rivhitProforma({ order, lead, due }) {
  const demo = rivhitIsDemo();
  const types = await rivhitTypes();
  const amt = round2(due);
  const full = Math.abs(amt - round2(order.amount)) < 0.005;
  const what = String(order.description || '').slice(0, 180);
  const items = full
    ? rivhitItems(order, amt)
    : [{ description: `יתרה לתשלום על הזמנה ${order.id}${what ? ` — ${what}` : ''}`.slice(0, 250), quantity: 1, price_nis: amt }];
  const data = await rivhit('Document.New', {
    document_type: types.proforma, ...rivhitCustomer(lead, { demo }), price_include_vat: true, items, comments: `הזמנה ${order.id}`,
  });
  if (!data?.document_number) throw new Error('Rivhit Document.New: no document number in the answer');
  return { ...result(data, 'ProformaInvoice'), amount: amt };
}
