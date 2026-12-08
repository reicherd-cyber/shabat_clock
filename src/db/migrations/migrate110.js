// crm_orders: the proforma (חשבון עסקה) issued for the order — a Cardcom document
// asking for what is still due, sent BEFORE payment. Not a tax document: the tax
// invoice-receipt is still issued per payment (crm_payments.doc_*). One current
// proforma per order (issuing again replaces it here; Cardcom keeps both).
// Additive and idempotent.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column],
  );
  return r.length > 0;
};

export async function migrate110(conn) {
  if (await hasColumn(conn, 'crm_orders', 'proforma_number')) return;
  await conn.query(`ALTER TABLE crm_orders
    ADD COLUMN proforma_number INT NULL,
    ADD COLUMN proforma_url VARCHAR(500) NULL,
    ADD COLUMN proforma_amount DECIMAL(10,2) NULL,
    ADD COLUMN proforma_at DATETIME NULL`);
}
