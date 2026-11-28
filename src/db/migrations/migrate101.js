// Orders built from the product catalog (services/catalog.js): the priced lines are
// kept on the order as JSON ([{key,label,qty,unit,total}]) — the snapshot of what was
// sold at what price, which later becomes the invoice lines. NULL = a free-text order
// from before the catalog. Additive and idempotent (dev and prod share the database).
export async function migrate101(conn) {
  const [cols] = await conn.query(
    `SELECT 1 FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND column_name = 'items'`,
  );
  if (!cols.length) await conn.query('ALTER TABLE crm_orders ADD COLUMN items TEXT NULL');
}
