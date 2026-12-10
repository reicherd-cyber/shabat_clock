import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanBilling, addressLine, invoiceParty, parseBilling } from '../src/services/orderBilling.js';

const GOOD = { name: ' ישראל  ישראלי ', tax_id: '12345678-2', phone: '050-1234567', email: 'A@Example.com', city: 'בני ברק', street: 'רבי עקיבא', house: '12', apt: '3', notes: ' קומה 2 ' };

test('cleanBilling: trims, normalizes and keeps a full form', () => {
  const { billing, fields } = cleanBilling(GOOD);
  assert.equal(fields, undefined);
  assert.deepEqual(billing, { name: 'ישראל ישראלי', tax_id: '123456782', phone: '0501234567', email: 'a@example.com', city: 'בני ברק', street: 'רבי עקיבא', house: '12', apt: '3', notes: 'קומה 2' });
});

test('cleanBilling: names every missing or bad field; ID and apartment are optional', () => {
  assert.deepEqual(Object.keys(cleanBilling({}).fields).sort(), ['city', 'email', 'house', 'name', 'phone', 'street']);
  assert.deepEqual(Object.keys(cleanBilling(null).fields).sort(), ['city', 'email', 'house', 'name', 'phone', 'street']);
  assert.ok(cleanBilling({ ...GOOD, tax_id: '', apt: '', notes: '' }).billing);
  assert.deepEqual(Object.keys(cleanBilling({ ...GOOD, tax_id: '123' }).fields), ['tax_id']);
  assert.deepEqual(Object.keys(cleanBilling({ ...GOOD, email: 'a@b' }).fields), ['email']);
  assert.deepEqual(Object.keys(cleanBilling({ ...GOOD, phone: '12345' }).fields), ['phone']);
});

test('addressLine / invoiceParty: the order details win over the sales card; none → the card', () => {
  const { billing } = cleanBilling(GOOD);
  assert.equal(addressLine(billing), 'רבי עקיבא 12, דירה 3');
  assert.equal(addressLine({ ...billing, apt: '' }), 'רבי עקיבא 12');
  const lead = { id: 5, name: 'כרטיס', email: 'old@x.co', phone: '0520000000', city: 'חיפה', tax_id: null };
  assert.equal(invoiceParty(lead, null), lead);
  const p = invoiceParty(lead, billing);
  assert.deepEqual([p.id, p.name, p.email, p.city, p.tax_id, p.address], [5, 'ישראל ישראלי', 'a@example.com', 'בני ברק', '123456782', 'רבי עקיבא 12, דירה 3']);
  assert.equal(parseBilling('{bad'), null);
  assert.equal(parseBilling(null), null);
});

test('invoiceParty: an empty ID on the order stays empty — the ID on the sales card belongs to someone else', () => {
  const lead = { id: 5, name: 'חברה ישנה', tax_id: '512345678' };
  assert.equal(invoiceParty(lead, { name: 'אדם פרטי', tax_id: '' }).tax_id, null);
  assert.equal(invoiceParty(lead, { name: 'אדם פרטי', tax_id: '123456782' }).tax_id, '123456782');
  assert.equal(invoiceParty(lead, { name: 'צילום ישן בלי השדה' }).tax_id, '512345678');
  // …but an order under the card's own name keeps the ID the office recorded
  assert.equal(invoiceParty(lead, { name: ' חברה  ישנה ', tax_id: '' }).tax_id, '512345678');
});
