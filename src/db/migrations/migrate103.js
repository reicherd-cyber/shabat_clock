// cardcom_transactions.page_url: the hosted payment page's address, kept so a second
// "pay" press on the same order gets the SAME page back instead of a second page
// for the full balance (two pages completed = two charges). Additive and idempotent —
// dev and prod share the database, and code that predates this ignores the column.
export async function migrate103(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'cardcom_transactions' AND column_name = 'page_url'",
  );
  if (!r.length) await conn.query('ALTER TABLE cardcom_transactions ADD COLUMN page_url VARCHAR(500) NULL');
}
