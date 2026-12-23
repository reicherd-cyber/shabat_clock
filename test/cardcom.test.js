import test from 'node:test';
import assert from 'node:assert/strict';

// cardcom.js imports the DB pool; these tests touch only its pure helpers.
process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const { modeFor, credsFor, productsFor, documentFor, proformaDocumentFor, proformaCurrent, lpStatus, paidFields, DOC_TYPE, PROFORMA_DOC_TYPE } = await import('../src/services/cardcom.js');

const ITEMS = JSON.stringify([
  { key: 'c2-install', label: 'שעון שבת חכם — 2 ערוצים כולל התקנה', qty: 1, unit: 2000, total: 2000 },
  { key: 'c4', label: 'שעון שבת חכם — 4 ערוצים (ללא התקנה)', qty: 2, unit: 1800, total: 3600 },
]);
const ORDER = { id: 7, description: '2 ערוצים + התקנה, 2× 4 ערוצים', amount: '5600.00', items: ITEMS };

test('modeFor: live only when this server says so explicitly; everything else is test', () => {
  assert.equal(modeFor({ CARDCOM_MODE: 'live' }), 'live');
  assert.equal(modeFor({ CARDCOM_MODE: ' LIVE ' }), 'live');
  assert.equal(modeFor({}), 'test');
  assert.equal(modeFor({ CARDCOM_MODE: '' }), 'test');
  assert.equal(modeFor({ CARDCOM_MODE: 'test' }), 'test');
  assert.equal(modeFor({ CARDCOM_MODE: 'dev' }), 'test'); // the dev server's own .env says dev
  assert.equal(modeFor({ CARDCOM_MODE: 'production' }), 'test');
  // real terminal details present but no explicit mode → still test
  assert.equal(modeFor({ CARDCOM_TERMINAL: '111', CARDCOM_API_NAME: 'x' }), 'test');
});

test('credsFor: test and live read different variables; missing → null', () => {
  const env = { CARDCOM_TERMINAL: '111', CARDCOM_API_NAME: 'live', CARDCOM_API_PASSWORD: 'lp', CARDCOM_TERMINAL_TEST: '222', CARDCOM_API_NAME_TEST: 'tst', CARDCOM_API_PASSWORD_TEST: 'tp' };
  assert.deepEqual(credsFor('test', env), { mode: 'test', terminal: 222, apiName: 'tst', apiPassword: 'tp' });
  assert.deepEqual(credsFor('live', env), { mode: 'live', terminal: 111, apiName: 'live', apiPassword: 'lp' });
  assert.equal(credsFor('test', { CARDCOM_TERMINAL: '111', CARDCOM_API_NAME: 'live' }), null);
  assert.equal(credsFor('live', { CARDCOM_TERMINAL: 'abc', CARDCOM_API_NAME: 'x' }), null);
});

test('productsFor: full payment → the catalog lines, summing to the amount', () => {
  const p = productsFor(ORDER, 5600);
  assert.deepEqual(p.map((l) => [l.UnitCost, l.Quantity]), [[2000, 1], [1800, 2]]);
  assert.equal(p.reduce((a, l) => a + l.UnitCost * l.Quantity, 0), 5600);
});

test('productsFor: partial payment → one on-account line for exactly that amount', () => {
  const p = productsFor(ORDER, 1000);
  assert.equal(p.length, 1);
  assert.equal(p[0].UnitCost, 1000);
  assert.equal(p[0].Quantity, 1);
  assert.match(p[0].Description, /על חשבון הזמנה 7/);
});

test('productsFor: free-text order (no items) and items that do not sum → single line', () => {
  assert.deepEqual(productsFor({ id: 3, description: 'התקנה מיוחדת', amount: 500, items: null }, 500),
    [{ Description: 'התקנה מיוחדת', UnitCost: 500, Quantity: 1 }]);
  const edited = { ...ORDER, amount: 5000 }; // amount edited by hand, lines no longer sum
  assert.equal(productsFor(edited, 5000).length, 1);
  assert.equal(productsFor({ ...ORDER, items: '{bad json' }, 5600).length, 1);
});

test('documentFor: invoice header from the customer card', () => {
  const d = documentFor({ name: 'דוד', email: 'a@b.co', phone: '0501234567, 031234567', city: 'בני ברק', tax_id: '51-234567-8' }, [{ Description: 'x', UnitCost: 1, Quantity: 1 }]);
  assert.equal(d.DocumentTypeToCreate, DOC_TYPE);
  assert.equal(d.Name, 'דוד');
  assert.equal(d.Email, 'a@b.co');
  assert.equal(d.IsSendByEmail, true);
  assert.equal(d.TaxId, '512345678');
  assert.equal(d.Mobile, '0501234567');
  const bare = documentFor({ name: 'בלי מייל' }, []);
  assert.equal(bare.IsSendByEmail, false);
  assert.equal('Email' in bare, false);
  assert.equal('TaxId' in bare, false);
});

test('lpStatus: paid only when page AND card transaction succeeded for the right amount', () => {
  const ok = { ResponseCode: 0, TranzactionInfo: { ResponseCode: 0, TranzactionId: 99, Amount: 2000 } };
  assert.equal(lpStatus(ok, 2000), 'paid');
  assert.equal(lpStatus(ok, '2000.00'), 'paid');
  assert.equal(lpStatus(ok, 1999), 'paid_other'); // the card WAS charged, a different amount: recorded and flagged, never "failed"
  assert.equal(lpStatus({ ResponseCode: 0, TranzactionInfo: { ResponseCode: 33, TranzactionId: 99, Amount: 2000 } }, 2000), 'failed');
  assert.equal(lpStatus({ ResponseCode: 0 }, 2000), 'failed'); // no transaction at all
  assert.equal(lpStatus({ ResponseCode: 0, TranzactionInfo: { ResponseCode: 0, TranzactionId: 0, Amount: 2000 } }, 2000), 'failed');
});

test('lpStatus: not-finished codes are pending, everything else failed', () => {
  for (const c of [5117, 5118, 5119]) assert.equal(lpStatus({ ResponseCode: c }, 10), 'pending');
  assert.equal(lpStatus({ ResponseCode: 603 }, 10), 'failed');
  assert.equal(lpStatus(null, 10), 'failed');
});

test('paidFields: keeps the transaction and invoice details', () => {
  const f = paidFields({
    TranzactionInfo: { TranzactionId: 123, ApprovalNumber: '0456', Last4CardDigits: 42, NumberOfPayments: 3 },
    DocumentInfo: { DocumentType: 'TaxInvoiceAndReceipt', DocumentNumber: 17, DocumentUrl: 'https://x/doc' },
  });
  assert.deepEqual(f, { tranzaction_id: 123, approval_number: '0456', last4: '0042', num_payments: 3, doc_type: 'TaxInvoiceAndReceipt', doc_number: 17, doc_url: 'https://x/doc' });
  const g = paidFields({ TranzactionInfo: { TranzactionId: 5, Last4CardDigitsString: '1234', DocumentNumber: 8, DocumentUrl: 'u' } });
  assert.equal(g.last4, '1234');
  assert.equal(g.num_payments, 1);
  assert.equal(g.doc_number, 8);
  assert.equal(paidFields({ TranzactionInfo: { TranzactionId: 5 } }).last4, null);
});

// ── regression: attachment ids can never leave the attachments folder ────────
test('resolveAttachments: an id that walks out of the folder is ignored', async () => {
  const { resolveAttachments } = await import('../src/services/emailAttachments.js');
  for (const id of ['aaaaaaaaaaaaaaaa__/../../../.env', 'aaaaaaaaaaaaaaaa__..\..\..\.env', 'aaaaaaaaaaaaaaaa__../package.json', 'aaaaaaaaaaaaaaaa__.env', 'aaaaaaaaaaaaaaaa__a/b.pdf']) {
    assert.deepEqual(resolveAttachments([id]), [], id);
  }
});

test('clampPayments: 12 unless the setting names a whole number Cardcom accepts (1–36)', async () => {
  const { clampPayments } = await import('../src/services/cardcom.js');
  assert.equal(clampPayments(''), 12);
  assert.equal(clampPayments(undefined), 12);
  assert.equal(clampPayments('6'), 6);
  assert.equal(clampPayments(' 1 '), 1);
  assert.equal(clampPayments('36'), 36);
  assert.equal(clampPayments('37'), 12);
  assert.equal(clampPayments('0'), 12);
  assert.equal(clampPayments('2.5'), 12);
  assert.equal(clampPayments('abc'), 12);
});

test('proformaDocumentFor: whole order due → a proforma with the real lines, never e-mailed by Cardcom', () => {
  const d = proformaDocumentFor({ name: 'דוד', email: 'a@b.co', tax_id: '512345678' }, ORDER, 5600);
  assert.equal(d.DocumentTypeToCreate, PROFORMA_DOC_TYPE);
  assert.notEqual(PROFORMA_DOC_TYPE, DOC_TYPE);
  assert.equal(d.IsSendByEmail, false);
  assert.equal(d.Name, 'דוד');
  assert.deepEqual(d.Products.map((l) => [l.UnitCost, l.Quantity]), [[2000, 1], [1800, 2]]);
});

test('proformaDocumentFor: part already paid → one line for exactly the balance', () => {
  const d = proformaDocumentFor({ name: 'דוד' }, ORDER, 1600);
  assert.equal(d.Products.length, 1);
  assert.equal(d.Products[0].UnitCost, 1600);
  assert.equal(d.Products[0].Quantity, 1);
  assert.match(d.Products[0].Description, /יתרה לתשלום על הזמנה 7/);
});

test('proformaCurrent: only while it asks for exactly what is owed on an open order', () => {
  const o = { status: 'open', proforma_number: 12, proforma_amount: '5600.00' };
  assert.equal(proformaCurrent(o, 5600), true);
  assert.equal(proformaCurrent(o, 3600), false, 'a payment since → stale');
  assert.equal(proformaCurrent(o, 0), false, 'paid in full');
  assert.equal(proformaCurrent({ ...o, status: 'cancelled' }, 5600), false);
  assert.equal(proformaCurrent({ status: 'open', proforma_number: null, proforma_amount: null }, 5600), false, 'none issued');
  assert.equal(proformaCurrent({ ...o, proforma_amount: '0.30' }, 0.1 + 0.2), true, 'float dust is not a difference');
});

test('card payments are off on the live terminal; the switch stops only a live server', async () => {
  const { cardPayAllowed, CARD_PAYMENTS_SUSPENDED_LIVE } = await import('../src/services/cardcom.js');
  assert.equal(CARD_PAYMENTS_SUSPENDED_LIVE, true);
  assert.equal(cardPayAllowed({ configured: true, mode: 'live' }), false);
  assert.equal(cardPayAllowed({ configured: true, mode: 'live' }, false), true, 'switched on → card on live');
  assert.equal(cardPayAllowed({ configured: true, mode: 'test' }), true);
  assert.equal(cardPayAllowed({ configured: false, mode: 'live' }), false);
  assert.equal(cardPayAllowed({ configured: true, mode: 'live' }, true), false, 'switched off → no card on live');
  assert.equal(cardPayAllowed({ configured: true, mode: 'test' }, true), true, '…but a test server keeps it');
});

test('a refund to the card: only a Cardcom card payment, the whole charge, on the terminal that took it, once', async () => {
  const { refundBlocker, isCardPayment } = await import('../src/services/cardcom.js');
  const p = { method: 'credit', cardcom_tx_id: 7, amount: '250.00', refund_state: null };
  const tx = { status: 'paid', mode: 'live', amount: '250.00', tranzaction_id: 123456 };
  assert.equal(refundBlocker(p, tx, 'live'), null);
  assert.equal(isCardPayment(p), true);
  assert.equal(isCardPayment({ method: 'credit', cardcom_tx_id: null }), false, 'a card payment typed in by hand');
  assert.match(refundBlocker({ ...p, method: 'cash', cardcom_tx_id: null }, null, 'live'), /לא בוצע בכרטיס/);
  assert.match(refundBlocker({ ...p, refund_state: 'done' }, tx, 'live'), /כבר הוחזר/);
  assert.equal(refundBlocker({ ...p, refund_state: 'issuing' }, tx, 'live'), null, 'a lost answer may be tried again');
  assert.match(refundBlocker(p, tx, 'test'), /מסוף אחר/, 'a live charge is never refunded from a test server');
  assert.match(refundBlocker(p, { ...tx, mode: 'test' }, 'live'), /מסוף אחר/);
  assert.match(refundBlocker(p, { ...tx, status: 'pending' }, 'live'), /לא נמצאה/);
  assert.match(refundBlocker(p, { ...tx, tranzaction_id: null }, 'live'), /לא נמצאה/);
  assert.match(refundBlocker({ ...p, amount: '200.00' }, tx, 'live'), /שונה מסכום העסקה/);
});

test('a refund whose answer was lost is sent again only after a person checked in Cardcom', async () => {
  const { refundResendBlocker } = await import('../src/services/cardcom.js');
  assert.equal(refundResendBlocker(null), null, 'a first refund is sent');
  assert.match(refundResendBlocker('issuing'), /בדקו באתר קארדקום/, 'a plain retry is refused');
  assert.match(refundResendBlocker('issuing', false), /בדקו באתר קארדקום/);
  assert.equal(refundResendBlocker('issuing', true), null, 'sent again once someone looked and found no refund');
});

test('the superadmin test order is recognised only by its exact description and ₪1 amount', async () => {
  const { looksLikeTestOrder, TEST_ORDER } = await import('../src/services/cardcom.js');
  assert.equal(looksLikeTestOrder({ description: TEST_ORDER.description, amount: '1.00' }), true);
  assert.equal(looksLikeTestOrder({ description: TEST_ORDER.description, amount: '900.00' }), false, 'a real amount is never a test order');
  assert.equal(looksLikeTestOrder({ description: 'ערוץ אחד', amount: '1.00' }), false);
  assert.equal(looksLikeTestOrder(null), false);
});
