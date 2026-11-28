// The product catalog for orders: 1–4 channels, each with or without installation
// — eight items. Prices come from the same setting the service menu quotes
// (menu.info.price_table: "900,1200,1500,1800|1600,2000,2400,2800" = without | with
// installation, per channel count, ILS INCLUDING VAT), so the price the bot tells a
// customer and the price on their order can never drift apart. Pure functions.

const CHANNEL_HE = { 1: 'ערוץ אחד', 2: '2 ערוצים', 3: '3 ערוצים', 4: '4 ערוצים' };
export const DEFAULT_PRICE_TABLE = '900,1200,1500,1800|1600,2000,2400,2800';

// "a,b,c,d|e,f,g,h" → { plain: [4 prices], install: [4 prices] }, or null when malformed.
export function parsePriceTable(str) {
  const [a, b] = String(str || '').split('|');
  const nums = (s) => String(s || '').split(',').map((x) => Number(x.trim()));
  const plain = nums(a); const install = nums(b);
  const ok = (arr) => arr.length === 4 && arr.every((n) => Number.isFinite(n) && n > 0);
  return ok(plain) && ok(install) ? { plain, install } : null;
}

// The eight items, in display order (channels ascending; without installation first).
export function buildCatalog(priceTable) {
  const t = parsePriceTable(priceTable) || parsePriceTable(DEFAULT_PRICE_TABLE);
  const items = [];
  for (let c = 1; c <= 4; c += 1) {
    for (const install of [false, true]) {
      items.push({
        key: `c${c}${install ? '-install' : ''}`,
        channels: c,
        install,
        label: `שעון שבת חכם — ${CHANNEL_HE[c]}${install ? ' כולל התקנה' : ' (ללא התקנה)'}`,
        price: (install ? t.install : t.plain)[c - 1],
      });
    }
  }
  return items;
}

// Prices an order from catalog keys + quantities. The SERVER prices — a client can
// only say which items and how many, never what they cost. Returns the priced
// lines, the total (incl. VAT) and a one-line description for lists.
export function priceOrder(catalog, lines) {
  const byKey = new Map(catalog.map((i) => [i.key, i]));
  const merged = new Map();
  for (const l of Array.isArray(lines) ? lines : []) {
    const item = byKey.get(String(l?.key || ''));
    const qty = Number(l?.qty);
    if (!item || !Number.isInteger(qty) || qty < 1 || qty > 99) continue;
    merged.set(item.key, Math.min(99, (merged.get(item.key) || 0) + qty));
  }
  const items = catalog.filter((i) => merged.has(i.key)).map((i) => {
    const qty = merged.get(i.key);
    return { key: i.key, label: i.label, channels: i.channels, install: i.install, qty, unit: i.price, total: i.price * qty };
  });
  const amount = items.reduce((a, i) => a + i.total, 0);
  const description = items
    .map((i) => `${i.qty > 1 ? `${i.qty}× ` : ''}${CHANNEL_HE[i.channels]}${i.install ? ' + התקנה' : ''}`)
    .join(', ');
  return { items, amount, description };
}
