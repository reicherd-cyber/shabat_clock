// SUMIT: the pure builders of a document request and the rules that decide whether a
// document may be issued at all (no network, no database).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const {
  sumitCustomer, sumitItems, sumitProformaItems, sumitPayment, invoiceReceiptBody, proformaBody, pickByRef, closingHtml,
  accountKind, modeProblem, sumitMode, sumitConfigured, SUMIT_TEST_DEALER, SUMIT_DOC,
} = await import('../src/services/sumit.js');
const { invoiceProvider } = await import('../src/services/invoiceProvider.js');
const { cardInvoiceAction, docRef, docColumns, docParty, sweepPick } = await import('../src/services/invoicing.js');
const { sumit, sumitInvoiceReceipt } = await import('../src/services/sumit.js');

const ITEMS = JSON.stringify([
  { key: 'c2-install', label: 'שעון שבת חכם — 2 ערוצים כולל התקנה', qty: 1, unit: 2000, total: 2000 },
  { key: 'c4', label: 'שעון שבת חכם — 4 ערוצים (ללא התקנה)', qty: 2, unit: 1800, total: 3600 },
]);
const ORDER = { id: 7, description: '2 ערוצים + התקנה, 2× 4 ערוצים', amount: '5600.00', items: ITEMS };
const LEAD = { id: 31, name: 'דוד כהן', tax_id: '51-234567-8', phone: '0501234567, 031234567', email: 'a@b.co', city: 'בני ברק', address: 'הרצל 5' };

test('invoiceProvider: sumit only when this server says so; anything else is cardcom', () => {
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'sumit' }), 'sumit');
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: ' Sumit ' }), 'sumit');
  assert.equal(invoiceProvider({}), 'cardcom');
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'rivhit' }), 'cardcom');
});

test('configured needs both the business id and the key; live only on the exact word', () => {
  assert.equal(sumitConfigured({ SUMIT_COMPANY_ID: '123', SUMIT_API_KEY: 'k' }), true);
  assert.equal(sumitConfigured({ SUMIT_COMPANY_ID: '123' }), false);
  assert.equal(sumitConfigured({ SUMIT_API_KEY: 'k' }), false);
  assert.equal(sumitMode({ SUMIT_MODE: 'live' }), 'live');
  assert.equal(sumitMode({ SUMIT_MODE: ' LIVE ' }), 'live');
  assert.equal(sumitMode({ SUMIT_MODE: 'production' }), 'test');
  assert.equal(sumitMode({}), 'test');
});

test('the business behind a key: the fictitious dealer number (or the word in its name) means test', () => {
  assert.equal(accountKind({ Name: 'zimna dev בדיקות', CorporateNumber: SUMIT_TEST_DEALER }), 'test');
  assert.equal(accountKind({ Name: 'zimna dev', CorporateNumber: '999999998' }), 'test');
  assert.equal(accountKind({ Name: 'עסק בדיקות', CorporateNumber: null }), 'test');
  assert.equal(accountKind({ Name: 'zimna', CorporateNumber: '517415204' }), 'live');
  assert.equal(accountKind(null), 'live'); // unknown is treated as real: never issue on a guess
});

test('documents are issued only when the business is what the server says it is', () => {
  assert.equal(modeProblem('test', 'test'), null);
  assert.equal(modeProblem('live', 'live'), null);
  assert.match(modeProblem('test', 'live'), /לעסק האמיתי/); // a dev server holding the real key
  assert.match(modeProblem('live', 'test'), /עסק בדיקות/); // production holding the test key
});

test('sumitCustomer: matched by our own key, with the details the invoice is made out to', () => {
  const c = sumitCustomer(LEAD);
  assert.match(c.ExternalIdentifier, /^Z31-[0-9a-z]+$/);
  assert.equal(c.SearchMode, 2);
  assert.equal(c.Name, 'דוד כהן');
  assert.equal(c.CompanyNumber, '512345678');
  assert.equal(c.Phone, '0501234567');
  assert.equal(c.EmailAddress, 'a@b.co');
  assert.equal(c.City, 'בני ברק');
  assert.equal(c.Address, 'הרצל 5');
});

test('sumitCustomer: the same sales card billed to another name or ח.פ. is another customer in Sumit', () => {
  const a = sumitCustomer(LEAD).ExternalIdentifier;
  assert.equal(sumitCustomer({ ...LEAD, phone: '0520000000', city: 'ירושלים' }).ExternalIdentifier, a); // same party
  assert.equal(sumitCustomer({ ...LEAD, name: ' דוד  כהן ' }).ExternalIdentifier, a); // spacing is not a new party
  assert.notEqual(sumitCustomer({ ...LEAD, name: 'כהן בע"מ' }).ExternalIdentifier, a);
  assert.notEqual(sumitCustomer({ ...LEAD, tax_id: '514444444' }).ExternalIdentifier, a);
  assert.notEqual(sumitCustomer({ ...LEAD, id: 32 }).ExternalIdentifier, a);
});

test('sumitItems: whole order → its lines at gross prices; part → one on-account line', () => {
  const full = sumitItems(ORDER, 5600);
  assert.deepEqual(full.map((l) => [l.UnitPrice, l.Quantity]), [[2000, 1], [1800, 2]]);
  assert.equal(full[0].Item.Name, 'שעון שבת חכם — 2 ערוצים כולל התקנה');
  assert.equal(full[0].Item.SearchMode, 1);
  const part = sumitItems(ORDER, 1000);
  assert.equal(part.length, 1);
  assert.equal(part[0].UnitPrice, 1000);
});

test('sumitProformaItems: whole order still due → its lines; part paid → one line for the balance', () => {
  assert.equal(sumitProformaItems(ORDER, 5600).length, 2);
  const rest = sumitProformaItems(ORDER, 600);
  assert.equal(rest.length, 1);
  assert.equal(rest[0].UnitPrice, 600);
  assert.match(rest[0].Item.Name, /יתרה לתשלום על הזמנה 7/);
});

test('sumitPayment: Sumit payment type per method, with the card / transfer details', () => {
  assert.deepEqual(sumitPayment('cash', 900), { Amount: 900, Type: 2 });
  const card = sumitPayment('credit', 6300, { last4: '4604', numPayments: 3 });
  assert.equal(card.Type, 5);
  assert.deepEqual(card.Details_CreditCard, { Payments: 3, EachPayment: 2100, FirstPayment: 2100, Last4Digits: '4604' });
  const odd = sumitPayment('credit', 100, { numPayments: 3 }).Details_CreditCard;
  assert.deepEqual([odd.FirstPayment, odd.EachPayment], [33.34, 33.33]); // the parts add up to the amount
  assert.deepEqual(sumitPayment('credit', 900, {}).Details_CreditCard, { Payments: 1, EachPayment: 900, FirstPayment: 900 });
  const tr = sumitPayment('transfer', 500, { reference: '778899', paidOn: '2026-12-15' });
  assert.equal(tr.Type, 3);
  assert.deepEqual(tr.Details_BankTransfer, { Reference: '778899', DueDate: '2026-12-15' });
  assert.deepEqual(sumitPayment('bit', 50), { Amount: 50, Type: 6, Details_Digital: { Type: 'Bit' } });
  assert.throws(() => sumitPayment('check', 100));
});

test('invoiceReceiptBody: an invoice-receipt whose lines and payment both equal the amount, carrying our reference', () => {
  const b = invoiceReceiptBody({ order: ORDER, lead: LEAD, amount: 5600, method: 'transfer', paidOn: '2026-12-15', reference: '4411', ref: 'הזמנה 7 · תשלום 9' });
  assert.equal(b.Details.Type, SUMIT_DOC.invoiceReceipt);
  assert.equal(b.Details.Date, '2026-12-15');
  assert.equal(b.Details.Description, 'הזמנה 7 · תשלום 9'); // our reference is the readable description line
  assert.equal(b.Details.ExternalReference, undefined); // nothing technical is printed on the document
  assert.equal(b.Details.IsDraft, undefined);
  assert.equal(b.VATIncluded, true);
  assert.deepEqual(b.Details.SendByEmail, { EmailAddress: 'a@b.co', Original: true, SendAsPaymentRequest: false });
  const lines = b.Items.reduce((a, l) => a + l.UnitPrice * l.Quantity, 0);
  assert.equal(lines, 5600);
  assert.equal(b.Payments.reduce((a, p) => a + p.Amount, 0), 5600);
});

test('invoiceReceiptBody: no customer email → Sumit is not asked to send anything', () => {
  const b = invoiceReceiptBody({ order: ORDER, lead: { ...LEAD, email: '' }, amount: 1000, method: 'cash' });
  assert.equal(b.Details.SendByEmail, undefined);
  assert.equal(b.Details.Description, 'הזמנה 7');
});

test('proformaBody: a proforma with no payments, never e-mailed by Sumit', () => {
  const b = proformaBody({ order: ORDER, lead: LEAD, due: 5600 });
  assert.equal(b.Details.Type, SUMIT_DOC.proforma);
  assert.equal(b.Payments, undefined);
  assert.equal(b.Details.SendByEmail, undefined);
  assert.equal(b.Details.ExternalReference, undefined);
  assert.equal(b.Details.Description, 'הזמנה 7');
});

test('pickByRef: only a real, numbered document carrying exactly our reference', () => {
  const docs = [
    { DocumentID: 1, DocumentNumber: 12475, Description: 'הזמנה 7 · תשלום 9' },
    { DocumentID: 2, DocumentNumber: null, Description: 'הזמנה 7 · תשלום 8' },
    { DocumentID: 3, DocumentNumber: 12476, Description: 'הזמנה 7 · תשלום 8', IsDraft: true },
    { DocumentID: 4, DocumentNumber: 12477, Description: 'הזמנה 7 · תשלום 90' },
  ];
  assert.equal(pickByRef(docs, 'הזמנה 7 · תשלום 9').DocumentID, 1);
  assert.equal(pickByRef(docs, 'הזמנה 7 · תשלום 8'), null); // unnumbered and draft do not count
  assert.equal(pickByRef(docs, 'הזמנה 7 · תשלום'), null); // never a prefix match (payment 9 is not payment 90)
  assert.equal(pickByRef([], 'x'), null);
  assert.equal(pickByRef(undefined, 'x'), null);
});

test('docRef: one readable reference per payment, naming its order', () => {
  assert.equal(docRef(12477, 58), 'הזמנה 12477 · תשלום 58');
  assert.notEqual(docRef(12477, 58), docRef(12477, 59));
});

test('docColumns: the issuing system is written with the document; an old-style result is a Cardcom one', () => {
  assert.deepEqual(docColumns({ doc_type: 'TaxInvoiceAndReceipt', doc_number: 12475, doc_url: 'u', provider: 'sumit', ext_id: 55 }), ['TaxInvoiceAndReceipt', 12475, 'u', 'sumit', 55, null]);
  assert.deepEqual(docColumns({ doc_type: 'TaxInvoiceAndReceipt', doc_number: 9, doc_url: null }), ['TaxInvoiceAndReceipt', 9, null, 'cardcom', null, null]);
  assert.equal(docColumns({ doc_type: 'x', doc_number: 1, doc_url: null, provider: 'sumit', ext_id: 2, mode: 'test' })[5], 'test');
});

test('a card payment gets a real invoice only for a real charge; a real charge on a test Sumit raises an alert', () => {
  assert.equal(cardInvoiceAction('live', 'live'), 'issue');
  assert.equal(cardInvoiceAction('test', 'test'), 'issue');
  assert.equal(cardInvoiceAction('test', 'live'), 'skip');
  assert.equal(cardInvoiceAction('live', 'test'), 'alert');
  assert.equal(cardInvoiceAction(null, 'live'), 'skip'); // unknown terminal mode is not a real charge
});

test('closingHtml: the total in a highlighted box, formatted as money, with the thank-you line', () => {
  const h = closingHtml(5600, 'סה"כ שולם');
  assert.match(h, /&#8362;5,600.00/);
  assert.match(h, /סה"כ שולם/);
  assert.match(h, /04-3131481/);
  assert.match(closingHtml(762.5, 'x'), /&#8362;762.50/);
  assert.match(invoiceReceiptBody({ order: ORDER, lead: LEAD, amount: 1000, method: 'cash' }).Details.ClosingTextHTML, /&#8362;1,000.00.*סה"כ שולם/);
  assert.match(proformaBody({ order: ORDER, lead: LEAD, due: 600 }).Details.ClosingTextHTML, /&#8362;600.00.*סה"כ לתשלום/);
});

test('docParty: on a test server a real customer address is dropped unless it is allow-listed', () => {
  const allowOnly = (a) => a === 'me@zimna.co.il';
  assert.equal(docParty({ id: 1, name: 'א', email: 'customer@example.com' }, allowOnly).email, '');
  assert.equal(docParty({ id: 1, name: 'א', email: 'me@zimna.co.il' }, allowOnly).email, 'me@zimna.co.il');
  assert.equal(docParty({ id: 1, name: 'א', email: 'customer@example.com' }, () => true).email, 'customer@example.com'); // production
  const b = invoiceReceiptBody({ order: ORDER, lead: docParty(LEAD, () => false), amount: 1000, method: 'cash' });
  assert.equal(b.Details.SendByEmail, undefined);
  assert.equal(b.Details.Customer.EmailAddress, undefined);
});

test('sweepPick: payments given up on and test charges on the real Sumit do not hide the ones behind them', () => {
  const rows = [{ id: 1, mode: 'live' }, { id: 2, mode: 'test' }, { id: 3, mode: 'live' }, { id: 4, mode: 'live' }];
  assert.deepEqual(sweepPick(rows, 'live', (id) => id === 1).map((r) => r.id), [3, 4]);
  assert.deepEqual(sweepPick(rows, 'test', () => false).map((r) => r.id), [2]); // a real charge on a test Sumit is not retried by the sweep (it raised its alert when recorded)
});

test('sumit(): only a business error is a refusal; a technical error means the outcome is unknown', async () => {
  const realFetch = globalThis.fetch;
  const env = { id: process.env.SUMIT_COMPANY_ID, key: process.env.SUMIT_API_KEY };
  process.env.SUMIT_COMPANY_ID = '1'; process.env.SUMIT_API_KEY = 'k';
  const answer = (body) => { globalThis.fetch = async () => ({ status: 200, json: async () => body }); };
  try {
    answer({ Status: 1, UserErrorMessage: 'מספר עוסק שגוי' });
    await assert.rejects(sumit('/x/'), (e) => e.code === 'VALIDATION' && e.sumitRefused === true);
    answer({ Status: 2, TechnicalErrorDetails: 'boom' });
    await assert.rejects(sumit('/x/'), (e) => !e.code && /technical error/.test(e.message));
    answer({ Status: 0, Data: { ok: 1 } });
    assert.deepEqual(await sumit('/x/'), { ok: 1 });
    globalThis.fetch = async () => { throw new Error('socket hang up'); };
    await assert.rejects(sumit('/x/'), (e) => !e.code && /no answer/.test(e.message));
  } finally {
    globalThis.fetch = realFetch;
    if (env.id === undefined) delete process.env.SUMIT_COMPANY_ID; else process.env.SUMIT_COMPANY_ID = env.id;
    if (env.key === undefined) delete process.env.SUMIT_API_KEY; else process.env.SUMIT_API_KEY = env.key;
  }
});

test('a crash while building the request is "nothing was sent", never "may exist"', async () => {
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return { status: 200, json: async () => ({ Status: 0, Data: {} }) }; };
  try {
    // order: null makes the body builder throw a TypeError before any request.
    await assert.rejects(sumitInvoiceReceipt({ order: null, lead: LEAD, amount: 10, method: 'cash' }), (e) => e.code === 'VALIDATION');
    assert.equal(called, false);
  } finally { globalThis.fetch = realFetch; }
});

test('releasable: a claim is released only when nothing can exist at the provider', async () => {
  const { releasable } = await import('../src/services/invoicing.js');
  const { ApiError } = await import('../src/config/errors.js');
  const notSent = new ApiError(400, 'VALIDATION', 'could not reach Sumit');
  const refused = Object.assign(new ApiError(400, 'VALIDATION', 'refused'), { sumitRefused: true });
  assert.equal(releasable(notSent, false), true); // a first attempt that never left
  assert.equal(releasable(refused, false), true);
  assert.equal(releasable(notSent, true), false); // a stuck row: the earlier attempt may have issued it
  assert.equal(releasable(refused, true), true); // …unless Sumit itself refused, after the lookup found nothing
  assert.equal(releasable(new Error('timeout'), false), false); // no answer is never a release
});
