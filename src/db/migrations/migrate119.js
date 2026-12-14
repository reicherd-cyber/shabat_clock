// Documents issued by SUMIT (services/sumit.js) next to the ones Cardcom issued:
// which system issued a payment's invoice, and that system's own id of the document
// (Sumit's DocumentID — needed to cancel / credit it, or to fetch its PDF, later).
// NULL provider = a Cardcom document (everything issued before this). Additive and
// idempotent.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  );
  return r.length > 0;
};

export async function migrate119(conn) {
  if (!(await hasColumn(conn, 'crm_payments', 'doc_provider'))) {
    await conn.query(`ALTER TABLE crm_payments
      ADD COLUMN doc_provider VARCHAR(16) NULL,
      ADD COLUMN doc_ext_id BIGINT UNSIGNED NULL`);
  }
}
