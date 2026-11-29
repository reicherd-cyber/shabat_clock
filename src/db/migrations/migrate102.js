// Cardcom payments + invoices (services/cardcom.js). Additive and idempotent — dev
// and prod share the database, and code that predates this ignores it.
//  - cardcom_transactions: one row per hosted payment page we opened for an order.
//    `status` moves pending → paid/failed exactly once (the settle step claims the
//    row with an atomic UPDATE, so Cardcom's webhook retries and the customer's
//    return page can never record the same payment twice).
//  - crm_payments: the invoice Cardcom issued for a payment (card, cash, transfer).
//  - crm_orders.pay_token: the unguessable id in the customer's own pay link.
//  - crm_leads.tax_id: ח.פ / עוסק מורשה, printed on a business customer's invoice.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  );
  return r.length > 0;
};

export async function migrate102(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS cardcom_transactions (
    id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    order_id       BIGINT UNSIGNED NOT NULL,
    lowprofile_id  VARCHAR(64) NULL,
    amount         DECIMAL(10,2) NOT NULL,
    mode           ENUM('test','live') NOT NULL,
    status         ENUM('pending','paid','failed') NOT NULL DEFAULT 'pending',
    tranzaction_id BIGINT NULL,
    approval_number VARCHAR(20) NULL,
    last4          VARCHAR(4) NULL,
    num_payments   INT NULL,
    doc_type       VARCHAR(40) NULL,
    doc_number     INT NULL,
    doc_url        VARCHAR(500) NULL,
    response_code  INT NULL,
    response_desc  VARCHAR(255) NULL,
    payment_id     BIGINT UNSIGNED NULL,
    created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at     DATETIME NULL,
    created_by     VARCHAR(32) NULL,
    UNIQUE KEY uq_lowprofile (lowprofile_id),
    INDEX idx_order (order_id, id),
    INDEX idx_status (status, created_at),
    CONSTRAINT fk_cardcom_tx_order FOREIGN KEY (order_id) REFERENCES crm_orders(id)
  )`);
  if (!(await hasColumn(conn, 'crm_payments', 'doc_url'))) {
    await conn.query(`ALTER TABLE crm_payments
      ADD COLUMN doc_type VARCHAR(40) NULL,
      ADD COLUMN doc_number INT NULL,
      ADD COLUMN doc_url VARCHAR(500) NULL,
      ADD COLUMN cardcom_tx_id BIGINT UNSIGNED NULL`);
  }
  if (!(await hasColumn(conn, 'crm_orders', 'pay_token'))) {
    await conn.query('ALTER TABLE crm_orders ADD COLUMN pay_token CHAR(32) NULL, ADD UNIQUE KEY uq_pay_token (pay_token)');
  }
  if (!(await hasColumn(conn, 'crm_leads', 'tax_id'))) {
    await conn.query('ALTER TABLE crm_leads ADD COLUMN tax_id VARCHAR(20) NULL');
  }
}
