// SUMIT (app.sumit.co.il) — the system the company's invoices and books are kept in.
// Every customer document issued here is issued BY Sumit; Cardcom only charges cards.
// API: POST https://api.sumit.co.il/<path>/ with a JSON body carrying
// Credentials { CompanyID, APIKey }; every answer is HTTP 200 with
// { Status (0 ok, 1 business error, 2 technical error), UserErrorMessage, Data }.
// Spec: https://app.sumit.co.il/swagger/v1/swagger.json (read 2026-12-15).
//
// Two things Sumit does NOT do for us, and this module therefore does itself:
//  - it has no "perform this request once" key. Every invoice therefore carries OUR
//    reference as its description line ("הזמנה 12477 · תשלום 58" — readable by the
//    customer, unlike a technical key, and nothing else is printed for it), and a
//    document whose answer was lost is found again by that line (sumitFindByRef)
//    before anything is issued a second time;
//  - a key says nothing about whether its business is the real one. The business is
//    asked once (sumitAccount) and must be the kind this server says it uses
//    (SUMIT_MODE): a dev server holding the real key, or production holding the test
//    key, issues nothing.
import { errors, ApiError } from '../config/errors.js';
import { productsFor } from './cardcom.js';

const BASE = 'https://api.sumit.co.il';
// Every Sumit test business ("תצורת בדיקות") carries this fictitious dealer number.
export const SUMIT_TEST_DEALER = '999999998';
export const SUMIT_DOC = { invoiceReceipt: 1, proforma: 3 }; // Details.Type
const PAY = { cash: 2, transfer: 3, credit: 5, bit: 6 }; // Payments[].Type
// Payment methods an invoice can be issued for here.
export const SUMIT_DOC_METHODS = { cash: 'מזומן', transfer: 'העברה בנקאית', bit: 'ביט', credit: 'כרטיס אשראי' };

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const creds = (env = process.env) => ({ CompanyID: Number(String(env.SUMIT_COMPANY_ID || '').trim()) || 0, APIKey: String(env.SUMIT_API_KEY || '').trim() });
export const sumitConfigured = (env = process.env) => { const c = creds(env); return Boolean(c.CompanyID && c.APIKey); };
// What this server SAYS its Sumit business is. Only the exact word "live" means the real one.
export const sumitMode = (env = process.env) => (String(env.SUMIT_MODE || '').trim().toLowerCase() === 'live' ? 'live' : 'test');

// "Nothing was sent to Sumit" — a refusal as far as the callers are concerned (they
// release their claim / record nothing), unlike a request that left and got no answer.
const notSent = (msg) => errors.validation(msg);

// One API call. A refusal (Status 1, a business error) is a validation error carrying
// Sumit's own message — nothing was done; it is marked `sumitRefused`. Anything else
// that is not a clean answer — no answer, a broken one, or Status 2 (a technical error
// on Sumit's side, which can follow a request that WAS carried out) — is a plain Error:
// callers must treat the outcome as unknown.
export async function sumit(path, body = {}, { timeoutMs = 25_000 } = {}) {
  if (!sumitConfigured()) throw notSent('סאמיט לא מוגדרת בשרת (חסרים SUMIT_COMPANY_ID / SUMIT_API_KEY)');
  let res;
  try {
    res = await fetch(BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Credentials: creds(), ...body }), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Sumit ${path}: no answer (${e.name || 'error'}: ${e.message})`);
  }
  const j = await res.json().catch(() => null);
  if (!j || typeof j.Status !== 'number') throw new Error(`Sumit ${path}: HTTP ${res.status}, unreadable answer`);
  if (j.Status === 1) {
    const e = errors.validation(`סאמיט דחתה את הבקשה: ${j.UserErrorMessage || j.TechnicalErrorDetails || 'Status 1'}`);
    e.sumitRefused = true;
    throw e;
  }
  if (j.Status !== 0) throw new Error(`Sumit ${path}: technical error (Status ${j.Status}) ${j.UserErrorMessage || j.TechnicalErrorDetails || ''}`.trim());
  return j.Data ?? {};
}

// ── which business is behind the key ──────────────────────────────────────────

// Pure: the kind of business from its own details.
export function accountKind(company) {
  const dealer = String(company?.CorporateNumber || '').replace(/\D/g, '');
  return dealer === SUMIT_TEST_DEALER || /בדיקות/.test(String(company?.Name || '')) ? 'test' : 'live';
}
// Pure: may this server issue documents? Only when the business really is what the
// server says it is.
export function modeProblem(declared, actual) {
  if (declared === actual) return null;
  return declared === 'live'
    ? 'השרת מוגדר לסאמיט אמיתית (SUMIT_MODE=live) אבל המפתח שייך לעסק בדיקות — לא מופקים מסמכים'
    : 'המפתח של סאמיט בשרת הזה שייך לעסק האמיתי, והשרת אינו מוגדר כשרת אמיתי (SUMIT_MODE=live) — לא מופקים מסמכים';
}

let account = null; // { key, kind } — asked once per process and per key
export async function sumitAccount() {
  const c = creds();
  const key = `${c.CompanyID}:${c.APIKey.slice(-6)}`;
  if (account?.key === key) return account;
  let data;
  try {
    data = await sumit('/website/companies/getdetails/', {}, { timeoutMs: 15_000 });
  } catch (e) {
    // Nothing was issued by this question, whatever went wrong with it.
    throw notSent(`לא ניתן לאמת את חשבון סאמיט לפני ההפקה: ${e.message}`);
  }
  account = { key, kind: accountKind(data.Company), name: data.Company?.Name || '' };
  return account;
}
export const _resetSumitAccount = () => { account = null; };

// Refuses (nothing sent) unless the business matches the declared mode. Returns the mode.
export async function sumitGuard() {
  const declared = sumitMode();
  const { kind } = await sumitAccount();
  const bad = modeProblem(declared, kind);
  if (bad) throw notSent(bad);
  return declared;
}

// ── pure builders (unit-tested) ───────────────────────────────────────────────

// A short stable fingerprint of who the invoice is made out to.
function partyHash(name, taxId) {
  const s = `${String(name || '').trim().replace(/\s+/g, ' ')}|${String(taxId || '').replace(/\D/g, '')}`;
  let h = 2166136261;
  for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(36);
}

// The customer on the document. Matched in Sumit by OUR key and created on first use.
// The key carries the sales card AND the name + ח.פ. the invoice is made out to: an
// order billed to other details than last time gets its own customer card in Sumit,
// so a document is never printed with an older name of the same sales card.
export function sumitCustomer(lead) {
  const name = String(lead?.name || 'לקוח').slice(0, 100);
  const taxId = String(lead?.tax_id || '').replace(/\D/g, '').slice(0, 9);
  const c = { ExternalIdentifier: `Z${lead?.id ?? 0}-${partyHash(name, taxId)}`, SearchMode: 2, Name: name };
  if (taxId) c.CompanyNumber = taxId;
  const phone = String(lead?.phone || '').split(',')[0].replace(/[^\d+]/g, '');
  if (phone) c.Phone = phone.slice(0, 15);
  const email = String(lead?.email || '').trim();
  if (email) c.EmailAddress = email;
  if (lead?.city) c.City = String(lead.city).slice(0, 50);
  if (lead?.address) c.Address = String(lead.address).slice(0, 100);
  return c;
}

// Document lines for `amount` of `order` — the same lines an invoice has always had
// here (whole order → the catalog lines, part → one on-account line). Prices are
// gross: the document is sent with VATIncluded.
export function sumitItems(order, amount) {
  return productsFor(order, amount).map((p) => ({
    Item: { Name: String(p.Description).slice(0, 250), SearchMode: 1 }, // 1 = never matched to a catalog item
    Quantity: p.Quantity, UnitPrice: round2(p.UnitCost),
  }));
}
// The lines of a proforma for what is still due: whole order → its lines; part
// already paid → one line for the balance.
export function sumitProformaItems(order, due) {
  const amt = round2(due);
  if (Math.abs(amt - round2(order.amount)) < 0.005) return sumitItems(order, amt);
  const what = String(order.description || '').slice(0, 180);
  return [{ Item: { Name: `יתרה לתשלום על הזמנה ${order.id}${what ? ` — ${what}` : ''}`.slice(0, 250), SearchMode: 1 }, Quantity: 1, UnitPrice: amt }];
}

// How the money came in, as a Sumit payment row.
export function sumitPayment(method, amount, { reference = null, paidOn = null, last4 = null, numPayments = 1 } = {}) {
  const type = PAY[method];
  if (!type) throw errors.validation('אמצעי התשלום הזה אינו מוגדר להפקת חשבונית בסאמיט');
  const row = { Amount: round2(amount), Type: type };
  if (method === 'credit') {
    // The split is printed on the document ("סכום כל תשלום"): equal payments, the
    // first one carrying the remainder of the rounding.
    const n = Math.max(1, Number(numPayments) || 1);
    const each = Math.floor((round2(amount) / n) * 100) / 100;
    row.Details_CreditCard = { Payments: n, EachPayment: each, FirstPayment: round2(round2(amount) - each * (n - 1)) };
    if (last4) row.Details_CreditCard.Last4Digits = String(last4).slice(-4);
  } else if (method === 'transfer') {
    row.Details_BankTransfer = {};
    const ref = String(reference || '').trim().slice(0, 30);
    if (ref) row.Details_BankTransfer.Reference = ref;
    if (paidOn) row.Details_BankTransfer.DueDate = String(paidOn).slice(0, 10);
  } else if (method === 'bit') {
    row.Details_Digital = { Type: 'Bit' };
  }
  return row;
}

// The closing block of a document, in the company's colours: the total in a highlighted
// box (Sumit's templates print it as a plain row) and a thank-you line with the service
// phone. Sumit keeps inline styles of this HTML as written (checked on the test
// business, 12.2026). Pure.
const money = (n) => round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function closingHtml(total, label) {
  return [
    '<table style="width:100%;border-collapse:collapse;margin-top:14px"><tr>',
    `<td style="background:#55707a;color:#ffffff;font-weight:bold;font-size:16px;padding:10px 14px;text-align:center;width:28%">&#8362;${money(total)}</td>`,
    `<td style="font-weight:bold;font-size:16px;padding:10px 14px;border-top:3px solid #2f4750">${label}</td>`,
    '<td style="width:40%"></td></tr></table>',
    '<p style="text-align:center;color:#55707a;font-size:13px;margin-top:26px"><b>תודה שבחרתם בזימנא</b><br>שירות לקוחות 04-3131481 · zimna.co.il</p>',
  ].join('');
}

// The whole request of a tax invoice-receipt for one payment. `ref` is OUR reference
// of this document — printed as its description line, and the one it is looked up by
// if the answer is lost.
export function invoiceReceiptBody({ order, lead, amount, method, paidOn = null, reference = null, card = null, ref = null }) {
  const email = String(lead?.email || '').trim();
  const Details = { Type: SUMIT_DOC.invoiceReceipt, Customer: sumitCustomer(lead), Description: ref ? String(ref).slice(0, 100) : `הזמנה ${order.id}`, Language: 0 };
  if (paidOn && /^\d{4}-\d{2}-\d{2}/.test(String(paidOn))) Details.Date = String(paidOn).slice(0, 10);
  if (email) Details.SendByEmail = { EmailAddress: email, Original: true, SendAsPaymentRequest: false };
  Details.ClosingTextHTML = closingHtml(amount, 'סה"כ שולם');
  return {
    Details, Items: sumitItems(order, amount), VATIncluded: true,
    Payments: [sumitPayment(method, amount, { reference, paidOn, last4: card?.last4, numPayments: card?.numPayments })],
  };
}
// The request of a proforma (חשבון עסקה). Never e-mailed by Sumit — the office sends
// it when it chooses.
export function proformaBody({ order, lead, due }) {
  const Details = { Type: SUMIT_DOC.proforma, Customer: sumitCustomer(lead), Description: `הזמנה ${order.id}`, Language: 0, ClosingTextHTML: closingHtml(due, 'סה"כ לתשלום') };
  return { Details, Items: sumitProformaItems(order, due), VATIncluded: true };
}

// Pure: of the documents Sumit listed, the one that carries our reference.
export function pickByRef(documents, ref) {
  const hits = (documents || []).filter((d) => d && !d.IsDraft && String(d.Description || '').trim() === String(ref).trim() && d.DocumentNumber);
  return hits.length ? hits[hits.length - 1] : null;
}

// ── documents ─────────────────────────────────────────────────────────────────
const DOC_TYPE_NAME = { [SUMIT_DOC.invoiceReceipt]: 'TaxInvoiceAndReceipt', [SUMIT_DOC.proforma]: 'ProformaInvoice' };
const result = (d, type, mode) => ({
  doc_type: DOC_TYPE_NAME[type], doc_number: Number(d.DocumentNumber) || null, doc_url: d.DocumentDownloadURL || null,
  mode, provider: 'sumit', ext_id: Number(d.DocumentID) || null,
});

// Is there already a document of this type carrying our reference (as its description)? Looks at the
// documents dated `dates` (the document's own date, and today — Sumit may have moved
// a date it did not accept). Returns the document's result, or null when none is
// listed. Throws like sumit(): a refusal → validation, no answer → plain Error.
export async function sumitFindByRef(type, ref, dates, mode = sumitMode()) {
  const days = [...new Set((dates || []).filter(Boolean).map((d) => String(d).slice(0, 10)))].sort();
  if (!ref || !days.length) return null;
  const all = [];
  for (let start = 0, more = true; more && start < 5000; start += 1000) {
    const data = await sumit('/accounting/documents/list/', {
      DocumentTypes: [type], DateFrom: days[0], DateTo: days[days.length - 1], IncludeDrafts: false,
      Paging: { StartIndex: start, PageSize: 1000 },
    });
    all.push(...(data.Documents || []));
    more = Boolean(data.HasNextPage);
  }
  const hit = pickByRef(all, ref);
  return hit ? result(hit, type, mode) : null;
}

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });

// Issue one document. With `ref`:
//  - `recover` (a previous attempt may have issued it): Sumit is asked first, and the
//    existing document is returned instead of a second one;
//  - when the request leaves and no answer comes back, Sumit is asked once whether the
//    document exists — found → it is returned as if the answer had arrived; not found
//    → the plain "outcome unknown" Error stays (the request may still be in the works).
async function issue(type, body, { ref = null, recover = false } = {}) {
  const mode = await sumitGuard();
  const dates = [body.Details.Date, today()];
  if (ref && recover) {
    let had;
    // Whatever stops this question, the earlier attempt's document may still exist:
    // never a "refusal" (which would let the caller issue again without knowing).
    try { had = await sumitFindByRef(type, ref, dates, mode); } catch (e) { throw new Error(`Sumit: could not check for an existing document (${e.message})`); }
    if (had) return { ...had, recovered: true };
  }
  let data;
  try {
    data = await sumit('/accounting/documents/create/', body);
  } catch (e) {
    if (e instanceof ApiError || !ref) throw e; // refused → nothing exists
    const had = await sumitFindByRef(type, ref, dates, mode).catch(() => null);
    if (had) return { ...had, recovered: true };
    throw e;
  }
  if (!data.DocumentNumber) throw new Error('Sumit documents/create: no document number in the answer');
  return result(data, type, mode);
}

// Building the request happens before anything is sent: whatever goes wrong there is
// "nothing was sent", never "the document may exist".
function built(make) {
  try { return make(); } catch (e) {
    if (e instanceof ApiError) throw e;
    throw notSent(`המסמך לא הופק — שגיאה בהכנת הבקשה לסאמיט: ${e.message}`);
  }
}

export async function sumitInvoiceReceipt({ order, lead, amount, method, paidOn = null, reference = null, card = null, ref = null, recover = false }) {
  const body = built(() => invoiceReceiptBody({ order, lead, amount, method, paidOn, reference, card, ref }));
  return issue(SUMIT_DOC.invoiceReceipt, body, { ref, recover });
}
// A proforma carries no reference: a second one is harmless (it is a request to pay,
// not a posting), so a lost answer is simply reported as unknown.
export async function sumitProforma({ order, lead, due }) {
  const doc = await issue(SUMIT_DOC.proforma, built(() => proformaBody({ order, lead, due })));
  return { ...doc, amount: round2(due) };
}

// ── expenses (supplier invoices) ──────────────────────────────────────────────
// POST /accounting/documents/addexpense/ — needs "ניהול הוצאות מלא" switched on in the
// business's expenses settings. Checked on the test business (12.2026):
//  - a FINAL expense is accepted only with a payment row (how it was paid); without
//    one Sumit answers "יש להזין מוטב/מחויב" — so an unpaid invoice is not sent;
//  - the supplier is matched by OUR key and created on first use;
//  - Lines[].Amount includes VAT; the document's Description comes back in
//    documents/list, so it carries our reference (as on income documents).
export const SUMIT_EXPENSE_TYPES = [15, 16, 17]; // expense invoice-receipt / invoice / receipt
const EXPENSE_PAY = { cash: 2, transfer: 3, check: 4, credit: 5, other: 8 };
export const SUMIT_EXPENSE_METHODS = { cash: 'מזומן', transfer: 'העברה בנקאית', credit: 'כרטיס אשראי', check: "צ'ק", other: 'אחר' };

// The supplier on an expense: by ח.פ. when there is one, else by name.
export function sumitSupplier({ name, taxId }) {
  const nm = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const tid = String(taxId || '').replace(/\D/g, '').slice(0, 9);
  const sup = { ExternalIdentifier: tid ? `ZS${tid}` : `ZS-${partyHash(nm, '')}`, SearchMode: 2, Name: nm || 'ספק' };
  if (tid) sup.CompanyNumber = tid;
  return sup;
}

// Pure: the whole add-expense request. `ref` = our reference (the Description line).
export function expenseBody({ supplierName, supplierTaxId, invoiceNumber, invoiceDate, amount, category, paidMethod, paidOn, ref, file = null }) {
  const type = EXPENSE_PAY[paidMethod];
  if (!type) throw errors.validation('כדי לשלוח הוצאה לסאמיט צריך לציין איך היא שולמה');
  const amt = round2(amount);
  if (!(amt > 0)) throw errors.validation('סכום ההוצאה חייב להיות גדול מאפס');
  const pay = { Amount: amt, Type: type };
  const when = String(paidOn || invoiceDate || '').slice(0, 10);
  if (paidMethod === 'transfer') pay.Details_BankTransfer = when ? { DueDate: when } : {};
  if (paidMethod === 'check') pay.Details_Cheque = when ? { DueDate: when } : {};
  if (paidMethod === 'credit') pay.Details_CreditCard = { Payments: 1 };
  if (paidMethod === 'other') pay.Details_Other = { Type: 'אחר' };
  const body = {
    Supplier: sumitSupplier({ name: supplierName, taxId: supplierTaxId }),
    Lines: [{ Item: { Name: String(category || 'הוצאות כלליות').slice(0, 100), SearchMode: 3 }, Amount: amt }],
    Payments: [pay], Description: String(ref || '').slice(0, 100) || undefined,
  };
  const num = String(invoiceNumber || '').trim().slice(0, 40);
  if (num) body.ExpenseNumber = num;
  if (/^\d{4}-\d{2}-\d{2}/.test(String(invoiceDate || ''))) body.Date = String(invoiceDate).slice(0, 10);
  if (file?.bytes?.length) { body.ExpenseFile = Buffer.from(file.bytes).toString('base64'); body.ExpenseFilename = String(file.name || 'invoice').slice(0, 120); }
  return body;
}

// Is there already an expense document carrying our reference?
export async function sumitFindExpense(ref, dates) {
  const days = [...new Set((dates || []).filter(Boolean).map((d) => String(d).slice(0, 10)))].sort();
  if (!ref || !days.length) return null;
  const data = await sumit('/accounting/documents/list/', {
    DocumentTypes: SUMIT_EXPENSE_TYPES, DateFrom: days[0], DateTo: days[days.length - 1], IncludeDrafts: false,
    Paging: { StartIndex: 0, PageSize: 1000 },
  });
  const hit = (data.Documents || []).filter((d) => d && !d.IsDraft && String(d.Description || '').trim() === String(ref).trim()).pop();
  return hit ? { ext_id: Number(hit.DocumentID) || null, doc_number: Number(hit.DocumentNumber) || null } : null;
}

// Record one supplier invoice as an expense in Sumit. Same contract as the income
// documents: a refusal / nothing sent → ApiError; no clean answer → plain Error (it may
// exist); `recover` asks Sumit for the document before sending again.
export async function sumitExpense(args, { recover = false } = {}) {
  const body = built(() => expenseBody(args));
  const mode = await sumitGuard();
  const dates = [body.Date, today()];
  const ref = body.Description;
  if (ref && recover) {
    let had;
    try { had = await sumitFindExpense(ref, dates); } catch (e) { throw new Error(`Sumit: could not check for an existing expense (${e.message})`); }
    if (had) return { ...had, mode, recovered: true };
  }
  let data;
  try {
    data = await sumit('/accounting/documents/addexpense/', body, { timeoutMs: 40_000 });
  } catch (e) {
    if (e instanceof ApiError || !ref) throw e;
    const had = await sumitFindExpense(ref, dates).catch(() => null);
    if (had) return { ...had, mode, recovered: true };
    throw e;
  }
  if (!data.DocumentID) throw new Error('Sumit addexpense: no document id in the answer');
  return { ext_id: Number(data.DocumentID), doc_number: null, mode };
}

// ── cancelling a document (credit) ────────────────────────────────────────────
// POST /accounting/documents/cancel/ { DocumentID } issues the credit document of a
// final document and returns its id, number and link. Checked on the test business
// (12.2026): Sumit does NOT refuse a second cancel of the same document — it issues a
// second credit — and the credit carries the ORIGINAL document's description. So the
// caller claims the payment first, and a credit that may already exist is looked up
// by that description (types 5-7, today) before anything is sent again.
export const SUMIT_CREDIT_TYPES = [5, 6, 7];
// `since` = the day the cancel was first attempted: a credit issued then must still be
// found when the retry comes on a later day.
export async function sumitFindCredit(ref, mode = sumitMode(), since = null) {
  if (!ref) return null;
  const day = today();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(since || '')) && since < day ? since : day;
  const data = await sumit('/accounting/documents/list/', { DocumentTypes: SUMIT_CREDIT_TYPES, DateFrom: from, DateTo: day, IncludeDrafts: false, Paging: { StartIndex: 0, PageSize: 1000 } });
  const hit = (data.Documents || []).filter((d) => d && !d.IsDraft && d.DocumentNumber && String(d.Description || '').trim() === String(ref).trim()).pop();
  return hit ? { doc_number: Number(hit.DocumentNumber), doc_url: hit.DocumentDownloadURL || null, ext_id: Number(hit.DocumentID) || null, mode } : null;
}
// `ref` = the description the original document was issued with (our reference).
export async function sumitCancel({ extId, ref = null, recover = false, reason = null, since = null }) {
  const id = Number(extId);
  if (!id) throw notSent('לחשבונית הזאת אין מזהה בסאמיט — מבטלים אותה בסאמיט עצמה');
  const mode = await sumitGuard();
  if (ref && recover) {
    let had;
    try { had = await sumitFindCredit(ref, mode, since); } catch (e) { throw new Error(`Sumit: could not check for an existing credit document (${e.message})`); }
    if (had) return { ...had, recovered: true };
  }
  let data;
  try {
    // Description is required by Sumit (a remark on the cancellation; the credit document itself keeps the original's description).
    data = await sumit('/accounting/documents/cancel/', { DocumentID: id, Description: String(reason || '').trim().slice(0, 100) || 'ביטול חשבונית' });
  } catch (e) {
    if (e instanceof ApiError || !ref) throw e;
    const had = await sumitFindCredit(ref, mode, since).catch(() => null);
    if (had) return { ...had, recovered: true };
    throw e;
  }
  if (!data.DocumentNumber) throw new Error('Sumit documents/cancel: no document number in the answer');
  return { doc_number: Number(data.DocumentNumber), doc_url: data.DocumentDownloadURL || null, ext_id: Number(data.DocumentID) || null, mode };
}
