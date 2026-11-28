import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePriceTable, buildCatalog, priceOrder, DEFAULT_PRICE_TABLE } from '../src/services/catalog.js';

test('parsePriceTable: reads without|with installation, rejects malformed', () => {
  assert.deepEqual(parsePriceTable('900,1200,1500,1800|1600,2000,2400,2800'),
    { plain: [900, 1200, 1500, 1800], install: [1600, 2000, 2400, 2800] });
  assert.equal(parsePriceTable('900,1200|1600,2000'), null);
  assert.equal(parsePriceTable('900,x,1500,1800|1600,2000,2400,2800'), null);
  assert.equal(parsePriceTable(''), null);
});

test('buildCatalog: eight items, 1–4 channels × with/without installation', () => {
  const c = buildCatalog(DEFAULT_PRICE_TABLE);
  assert.equal(c.length, 8);
  assert.deepEqual(c.map((i) => i.key), ['c1', 'c1-install', 'c2', 'c2-install', 'c3', 'c3-install', 'c4', 'c4-install']);
  assert.equal(c.find((i) => i.key === 'c2').price, 1200);
  assert.equal(c.find((i) => i.key === 'c2-install').price, 2000);
  assert.equal(c.find((i) => i.key === 'c4-install').price, 2800);
});

test('buildCatalog: a broken setting falls back to the default prices', () => {
  assert.equal(buildCatalog('garbage').find((i) => i.key === 'c1').price, 900);
});

test('priceOrder: server prices the lines and totals them', () => {
  const c = buildCatalog(DEFAULT_PRICE_TABLE);
  const r = priceOrder(c, [{ key: 'c2-install', qty: 1 }, { key: 'c4', qty: 2 }]);
  assert.equal(r.amount, 2000 + 2 * 1800);
  assert.deepEqual(r.items.map((i) => [i.key, i.qty, i.unit, i.total]), [['c2-install', 1, 2000, 2000], ['c4', 2, 1800, 3600]]);
  assert.equal(r.description, '2 ערוצים + התקנה, 2× 4 ערוצים');
});

test('priceOrder: ignores unknown keys, bad quantities and client-sent prices; merges duplicates', () => {
  const c = buildCatalog(DEFAULT_PRICE_TABLE);
  const r = priceOrder(c, [
    { key: 'c1', qty: 1, unit: 1, price: 1 }, { key: 'c1', qty: 2 },
    { key: 'nope', qty: 1 }, { key: 'c3', qty: 0 }, { key: 'c3', qty: 1.5 }, { key: 'c4', qty: -2 }, null,
  ]);
  assert.deepEqual(r.items.map((i) => [i.key, i.qty, i.unit]), [['c1', 3, 900]]);
  assert.equal(r.amount, 2700);
});

test('priceOrder: nothing valid → empty order', () => {
  const r = priceOrder(buildCatalog(DEFAULT_PRICE_TABLE), []);
  assert.deepEqual(r, { items: [], amount: 0, description: '' });
});
