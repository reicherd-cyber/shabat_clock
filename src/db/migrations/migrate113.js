// Quote numbers start at 15753 (the owner's choice, 2026-12-10): the quote number IS
// crm_quotes.id — it is what the customer and the quote document show. Migration 112
// created the table counting from 1001; this only ever RAISES the counter: quotes that
// already exist keep their numbers, and a table already past 15753 is left alone.
// Idempotent. Same care as migration 107 (order numbers).
export const FIRST_QUOTE_NUMBER = 15753;

export async function migrate113(conn) {
  // MySQL 8 answers information_schema from statistics cached for up to a day — a
  // stale figure could skip the raise or lower a counter that is already past it.
  await conn.query('SET SESSION information_schema_stats_expiry = 0');
  await conn.query('SET SESSION lock_wait_timeout = 10');
  try {
    const [[t]] = await conn.query(
      "SELECT AUTO_INCREMENT AS next FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'crm_quotes'",
    );
    const [[m]] = await conn.query('SELECT COALESCE(MAX(id), 0) AS max_id FROM crm_quotes');
    if (Number(m.max_id) >= FIRST_QUOTE_NUMBER || Number(t?.next) >= FIRST_QUOTE_NUMBER) return;
    await conn.query(`ALTER TABLE crm_quotes AUTO_INCREMENT = ${FIRST_QUOTE_NUMBER}`);
  } finally {
    // The connection goes back to the pool — leave it as it was found.
    await conn.query('SET SESSION lock_wait_timeout = DEFAULT').catch(() => {});
    await conn.query('SET SESSION information_schema_stats_expiry = DEFAULT').catch(() => {});
  }
}
