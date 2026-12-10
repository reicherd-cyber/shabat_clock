// crm_orders.quote_id: the price quote an order was opened from (crm_quotes.id), with a
// UNIQUE key — the database itself now refuses a second order for the same quote. Until
// now the only trace on the order was the note text "לפי הצעת מחיר N", which the office
// can edit away; an approval that broke off and was completed later could then not find
// its order and wrote another. Orders already opened from quotes are linked from the
// quotes' own order_id. Additive and idempotent.
export async function migrate114(conn) {
  const [c] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND column_name = 'quote_id'",
  );
  await conn.query('SET SESSION lock_wait_timeout = 10');
  try {
    if (!c.length) await conn.query('ALTER TABLE crm_orders ADD COLUMN quote_id BIGINT UNSIGNED NULL');
    await conn.query(
      `UPDATE crm_orders o JOIN crm_quotes q ON q.order_id = o.id AND q.deleted_at IS NULL
          SET o.quote_id = q.id WHERE o.quote_id IS NULL`);
    const [k] = await conn.query(
      "SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND index_name = 'uq_order_quote'",
    );
    if (!k.length) await conn.query('ALTER TABLE crm_orders ADD UNIQUE KEY uq_order_quote (quote_id)');
  } finally {
    await conn.query('SET SESSION lock_wait_timeout = DEFAULT').catch(() => {});
  }
}
