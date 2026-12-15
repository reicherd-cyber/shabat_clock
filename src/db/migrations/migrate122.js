// Three small additions for the accounting work (12.2026). Additive and idempotent.
//  - crm_payments.credit_*: an invoice cancelled from Zimna — the credit document
//    Sumit issued for it (services/invoicing.js cancelPaymentInvoice). A credited
//    payment is also soft-deleted, so it leaves the order's paid total; credit_state
//    'issuing' = a cancel is in flight or its answer was lost (the credit MAY exist).
//  - supplier_invoices.recurring_id: the recurring expense of the finance ledger this
//    invoice belongs to (its monthly / yearly bill). Such an invoice does not add a
//    second ledger entry — the recurring rule already counts the money.
//  - settings: the VAT reporting period, and the day the missing-invoices reminder last went out.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  );
  return r.length > 0;
};

export async function migrate122(conn) {
  if (!(await hasColumn(conn, 'crm_payments', 'credit_state'))) {
    await conn.query(`ALTER TABLE crm_payments
      ADD COLUMN credit_state VARCHAR(10) NULL,
      ADD COLUMN credit_doc_number INT NULL,
      ADD COLUMN credit_doc_url VARCHAR(500) NULL,
      ADD COLUMN credit_doc_ext_id BIGINT UNSIGNED NULL,
      ADD COLUMN credit_at DATETIME NULL,
      ADD COLUMN credit_reason VARCHAR(255) NULL,
      ADD COLUMN credit_by VARCHAR(32) NULL`);
  }
  if (!(await hasColumn(conn, 'supplier_invoices', 'recurring_id'))) {
    await conn.query('ALTER TABLE supplier_invoices ADD COLUMN recurring_id BIGINT UNSIGNED NULL');
  }
  await conn.query(
    `INSERT IGNORE INTO settings (setting_key, setting_value, description) VALUES
     ('finance.vat_period_months', '2', 'תקופת הדיווח למע"מ בחודשים: 1 = חודשי, 2 = דו-חודשי. קובע את התקופות בדף סגירת תקופה'),
     ('finance.recurring_reminded', '', 'החודש האחרון (YYYY-MM) שבו נשלחה תזכורת על חשבוניות חסרות להוצאות קבועות (מתעדכן לבד)')`);
}
