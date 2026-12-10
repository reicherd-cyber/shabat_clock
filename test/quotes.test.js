import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteState, quoteLines, cleanValidUntil, todayIL, quoteVersion, catalogWording } from '../src/services/quotes.js';

test('quoteState: stored status wins, then the validity date (inclusive of its last day)', () => {
  assert.equal(quoteState({ status: 'open', valid_until: null }, '2026-12-10'), 'open');
  assert.equal(quoteState({ status: 'open', valid_until: '2026-12-10' }, '2026-12-10'), 'open');
  assert.equal(quoteState({ status: 'open', valid_until: '2026-12-09' }, '2026-12-10'), 'expired');
  assert.equal(quoteState({ status: 'approved', valid_until: '2026-01-01' }, '2026-12-10'), 'approved');
  assert.equal(quoteState({ status: 'cancelled', valid_until: '2027-01-01' }, '2026-12-10'), 'cancelled');
});

test('todayIL is the Israeli calendar day, not the UTC one', () => {
  assert.equal(todayIL(new Date('2026-12-10T22:30:00Z')), '2026-12-11');
  assert.equal(todayIL(new Date('2026-12-10T12:00:00Z')), '2026-12-10');
});

const items = JSON.stringify([
  { key: 'c2', label: 'שעון שבת חכם — 2 ערוצים (ללא התקנה)', channels: 2, install: false, qty: 2, unit: 1200, total: 2400 },
  { key: 'c4-install', label: 'שעון שבת חכם — 4 ערוצים כולל התקנה', channels: 4, install: true, qty: 1, unit: 2800, total: 2800 },
]);

test('quoteLines: catalog lines that sum to the price are listed with no discount', () => {
  const r = quoteLines({ items, amount: 5200 });
  assert.equal(r.items.length, 2);
  assert.equal(r.discount, 0);
  assert.deepEqual(r.items[0], { label: 'שעון שבת חכם — 2 ערוצים (ללא התקנה)', qty: 2, unit: 1200, total: 2400 });
});

test('quoteLines: a lower price shows the difference as a discount', () => {
  const r = quoteLines({ items, amount: '4900.00' });
  assert.equal(r.items.length, 2);
  assert.equal(r.discount, 300);
});

test('quoteLines: a price above the lines, no lines, or broken lines → description only', () => {
  assert.deepEqual(quoteLines({ items, amount: 6000 }), { items: null, discount: 0 });
  assert.deepEqual(quoteLines({ items: null, amount: 100 }), { items: null, discount: 0 });
  assert.deepEqual(quoteLines({ items: '{oops', amount: 100 }), { items: null, discount: 0 });
});

test('cleanValidUntil: empty means no end date; a past or malformed date is refused', () => {
  assert.equal(cleanValidUntil('', '2026-12-10'), null);
  assert.equal(cleanValidUntil(null, '2026-12-10'), null);
  assert.equal(cleanValidUntil('2026-12-10', '2026-12-10'), '2026-12-10');
  assert.equal(cleanValidUntil('2027-01-31', '2026-12-10'), '2027-01-31');
  assert.throws(() => cleanValidUntil('2026-12-09', '2026-12-10'));
  assert.throws(() => cleanValidUntil('31/12/2026', '2026-12-10'));
  assert.throws(() => cleanValidUntil('2026-13-45', '2026-12-10'));
  assert.throws(() => cleanValidUntil('2027-02-30', '2026-12-10')); // JS would roll it over to 2 March
  assert.throws(() => cleanValidUntil('2027-04-31', '2026-12-10'));
});

test('quoteVersion: the stamp changes with anything the customer reads, and only with that', () => {
  const q = { description: 'a', items, amount: '4900.00', notes: 'n', valid_until: '2027-01-31', status: 'open', sent_at: null };
  const v = quoteVersion(q);
  assert.equal(v, quoteVersion({ ...q, amount: 4900, status: 'cancelled', sent_at: new Date() }));
  for (const change of [{ description: 'b' }, { amount: 4800 }, { notes: '' }, { valid_until: null }, { items: null }]) {
    assert.notEqual(v, quoteVersion({ ...q, ...change }));
  }
});

test('catalogWording: the description the catalog gives a set of lines', () => {
  assert.equal(catalogWording(JSON.parse(items)), '2× 2 ערוצים, 4 ערוצים + התקנה');
});
