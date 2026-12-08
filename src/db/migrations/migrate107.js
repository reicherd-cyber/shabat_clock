// Order numbers start at 12475 (the owner's choice, 2026-12-08): the order number
// IS crm_orders.id — it is what the customer, the pay page and the invoice line
// ("הזמנה <id>") show. Only ever raises the counter: orders that already exist keep
// their numbers, and a database already past 12475 is left alone. Idempotent.
export const FIRST_ORDER_NUMBER = 12475;

export async function migrate107(conn) {
  // MySQL 8 answers information_schema from statistics cached for up to a day —
  // a stale figure here could skip the raise, or LOWER a counter that is already
  // past 12475 and hand out order numbers a second time. Ask for the live value.
  await conn.query('SET SESSION information_schema_stats_expiry = 0');
  // The ALTER needs the table to itself for an instant. The site keeps serving
  // during a deploy: rather than queue every order query behind a waiting ALTER,
  // give up after a few seconds — the migration is not recorded and runs again
  // on the next start.
  await conn.query('SET SESSION lock_wait_timeout = 10');
  try {
    const [[t]] = await conn.query(
      "SELECT AUTO_INCREMENT AS next FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'crm_orders'",
    );
    const [[m]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM crm_orders');
    if (Number(m.max_id) >= FIRST_ORDER_NUMBER || Number(t?.next) >= FIRST_ORDER_NUMBER) return;
    await conn.query(`ALTER TABLE crm_orders AUTO_INCREMENT = ${FIRST_ORDER_NUMBER}`);
  } finally {
    // The connection goes back to the pool — leave it as it was found.
    await conn.query('SET SESSION lock_wait_timeout = DEFAULT').catch(() => {});
    await conn.query('SET SESSION information_schema_stats_expiry = DEFAULT').catch(() => {});
  }
}
