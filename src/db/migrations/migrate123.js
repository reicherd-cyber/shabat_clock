// crm_payments.doc_mode: whether a payment's document was issued on the real business
// ('live') or a test one ('test'). The dev database is a copy of production's, so a
// document id alone does not say which Sumit business it lives in — and an action on
// it (cancelling) must only ever reach the business that issued it. NULL = issued
// before this column (on production: a real document). Additive and idempotent.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  );
  return r.length > 0;
};

export async function migrate123(conn) {
  if (!(await hasColumn(conn, 'crm_payments', 'doc_mode'))) {
    await conn.query('ALTER TABLE crm_payments ADD COLUMN doc_mode VARCHAR(8) NULL');
  }
}
