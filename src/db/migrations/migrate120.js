// Supplier invoices (חשבוניות ספקים): every invoice the company RECEIVES is kept here
// — the file itself (data/supplier-invoices/<id>.<ext>), what was read from it, and
// what happened to it: approved by the office, entered into the finance ledger
// (finance_entries), and recorded as an expense in SUMIT (services/supplierInvoices.js).
//  - status: 'draft' (uploaded, waiting for the office to check it) → 'approved'.
//  - sumit_status: 'none' (not sent) → 'issuing' (a send is in flight, or its answer
//    was lost — the expense MAY exist in Sumit) → 'sent' / 'failed' (refused; nothing exists).
// Additive and idempotent.
export async function migrate120(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS supplier_invoices (
    id               BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    status           ENUM('draft','approved') NOT NULL DEFAULT 'draft',
    supplier_name    VARCHAR(100) NULL,
    supplier_tax_id  VARCHAR(20) NULL,
    invoice_number   VARCHAR(40) NULL,
    invoice_date     DATE NULL,
    amount           DECIMAL(10,2) NULL,
    vat              DECIMAL(10,2) NULL,
    category         VARCHAR(60) NULL,
    note             VARCHAR(255) NULL,
    paid_method      ENUM('cash','transfer','credit','check','other') NULL,
    paid_on          DATE NULL,
    file_name        VARCHAR(160) NOT NULL,
    file_ext         VARCHAR(8) NOT NULL,
    file_mime        VARCHAR(60) NOT NULL,
    file_size        INT UNSIGNED NOT NULL,
    file_sha256      CHAR(64) NOT NULL,
    ai_status        ENUM('none','read','failed') NOT NULL DEFAULT 'none',
    ai_note          VARCHAR(255) NULL,
    sumit_status     ENUM('none','issuing','sent','failed') NOT NULL DEFAULT 'none',
    sumit_doc_id     BIGINT UNSIGNED NULL,
    sumit_mode       VARCHAR(8) NULL,
    sumit_error      VARCHAR(255) NULL,
    sumit_at         DATETIME NULL,
    finance_entry_id BIGINT UNSIGNED NULL,
    approved_at      DATETIME NULL,
    approved_by      VARCHAR(32) NULL,
    created_at       DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at       DATETIME NULL,
    created_by       VARCHAR(32) NULL,
    updated_by       VARCHAR(32) NULL,
    deleted_at       DATETIME NULL,
    INDEX idx_date (invoice_date, id),
    INDEX idx_sha (file_sha256)
  )`);
}
