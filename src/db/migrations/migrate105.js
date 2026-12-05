// crm_orders.pay_pref: how the CUSTOMER asked to pay when they placed the order
// themselves from their panel — 'card' (Cardcom's hosted page, up to the allowed
// number of payments) or 'rep' (a Zimna representative settles it with them later).
// NULL = an order an admin wrote (no customer choice). Additive and idempotent.
export async function migrate105(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND column_name = 'pay_pref'",
  );
  if (!r.length) await conn.query('ALTER TABLE crm_orders ADD COLUMN pay_pref VARCHAR(10) NULL');
}
