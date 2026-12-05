// crm_orders.billing: the details the customer typed when they ordered from their
// panel — invoice name, ID / company number, phone, email, address, notes — as a JSON
// snapshot (services/orderBilling.js). The invoice for that order is issued to these.
// NULL = an order the office wrote. Additive and idempotent.
export async function migrate106(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND column_name = 'billing'",
  );
  if (!r.length) await conn.query('ALTER TABLE crm_orders ADD COLUMN billing TEXT NULL');
}
