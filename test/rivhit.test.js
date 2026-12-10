// Rivhit Online: the pure builders of a document request (no network).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const { rivhitCustomer, rivhitItems, rivhitPayment, rivhitIsDemo, rivhitConfigured, RIVHIT_DEMO_TOKEN } = await import('../src/services/rivhit.js');
const { invoiceProvider } = await import('../src/services/invoiceProvider.js');

const ITEMS = JSON.stringify([
  { key: 'c2-install', label: 'שעון שבת חכם — 2 ערוצים כולל התקנה', qty: 1, unit: 2000, total: 2000 },
  { key: 'c4', label: 'שעון שבת חכם — 4 ערוצים (ללא התקנה)', qty: 2, unit: 1800, total: 3600 },
]);
const ORDER = { id: 7, description: '2 ערוצים + התקנה, 2× 4 ערוצים', amount: '5600.00', items: ITEMS };
const TYPES = { cash: 2, transfer: 9, bit: 10, credit: 12 };

test('invoiceProvider: rivhit only when this server says so; anything else is cardcom', () => {
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'rivhit' }, false), 'rivhit');
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: ' Rivhit ' }, false), 'rivhit');
  assert.equal(invoiceProvider({}, false), 'cardcom');
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'other' }, false), 'cardcom');
});

test('Rivhit is suspended: every server issues documents with Cardcom, whatever its environment says', () => {
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'rivhit' }), 'cardcom');
  assert.equal(invoiceProvider({ INVOICE_PROVIDER: 'rivhit' }, true), 'cardcom');
});

test('demo token is recognised, whatever its letter case', () => {
  assert.equal(rivhitIsDemo({ RIVHIT_API_TOKEN: RIVHIT_DEMO_TOKEN.toLowerCase() }), true);
  assert.equal(rivhitIsDemo({ RIVHIT_API_TOKEN: 'A-REAL-TOKEN' }), false);
  assert.equal(rivhitConfigured({}), false);
});

test('rivhitCustomer: matched by our own key, created on first use, with the invoice details', () => {
  const c = rivhitCustomer({ id: 31, name: 'דוד', tax_id: '51-234567-8', phone: '0501234567, 031234567', city: 'בני ברק', address: 'הרצל 5' });
  assert.equal(c.acc_ref, 'Z31');
  assert.equal(c.find_by_acc_ref, true);
  assert.equal(c.create_customer, true);
  assert.equal(c.last_name, 'דוד');
  assert.equal(c.id_number, 512345678);
  assert.equal(c.phone, '0501234567');
  assert.equal(c.city, 'בני ברק');
});

test('rivhitCustomer: nothing that identifies a real person goes to the shared demo company', () => {
  const c = rivhitCustomer({ id: 31, name: 'דוד כהן', tax_id: '512345678', phone: '0501234567', email: 'a@b.co', city: 'בני ברק' }, { demo: true });
  assert.deepEqual(Object.keys(c).sort(), ['acc_ref', 'create_customer', 'customer_id', 'find_by_acc_ref', 'first_name', 'last_name'].sort());
  assert.equal(c.last_name, 'לקוח בדיקה');
  assert.doesNotMatch(JSON.stringify(c), /דוד|0501234567|512345678|a@b.co/);
});

test('rivhitItems: whole order → its lines at gross prices; part → one on-account line', () => {
  const full = rivhitItems(ORDER, 5600);
  assert.deepEqual(full.map((l) => [l.price_nis, l.quantity]), [[2000, 1], [1800, 2]]);
  const part = rivhitItems(ORDER, 1000);
  assert.equal(part.length, 1);
  assert.equal(part[0].price_nis, 1000);
});

test('rivhitPayment: the company type number per method, with the card / transfer details', () => {
  assert.deepEqual(rivhitPayment('cash', 900, TYPES), { payment_type: 2, amount_nis: 900, description: 'מזומן' });
  const card = rivhitPayment('credit', 6300, TYPES, { last4: '4604', approval: '0123456', numPayments: 3 });
  assert.equal(card.payment_type, 12);
  assert.equal(card.bank_account_number, '4604');
  assert.equal(card.check_number, 123456);
  assert.equal(card.number_of_payments, 3);
  const tr = rivhitPayment('transfer', 500, TYPES, { reference: 'אסמכתא 778899' });
  assert.equal(tr.payment_type, 9);
  assert.equal(tr.check_number, 778899);
  assert.throws(() => rivhitPayment('check', 100, TYPES));
});
