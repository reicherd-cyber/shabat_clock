// Order numbers start at 12475 (the owner's choice, 2026-12-08): the order number
// IS crm_orders.id — it is what the customer, the pay page and the invoice line
// ("הזמנה <id>") show. Only ever raises the counter: orders that already exist keep
// their numbers, and a database already past 12475 is left alone. Idempotent.
export const FIRST_ORDER_NUMBER = 12475;

export async function migrate107(conn) {
  const [[t]] = await conn.query(
    "SELECT AUTO_INCREMENT AS next FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'crm_orders'",
  );
  const [[m]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM crm_orders');
  // information_schema may lag behind (cached statistics) — MAX(id) is the truth for "already past it".
  if (Number(m.max_id) >= FIRST_ORDER_NUMBER || Number(t?.next) >= FIRST_ORDER_NUMBER) return;
  await conn.query(`ALTER TABLE crm_orders AUTO_INCREMENT = ${FIRST_ORDER_NUMBER}`);
}
