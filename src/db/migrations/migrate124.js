// supplier_invoice_files: further files of one supplier invoice. A supplier often sends
// an invoice AND its receipt for the same purchase; they are one expense, so the second
// file is attached to the first invoice instead of becoming a second row
// (services/supplierInvoices.js). The first file stays on supplier_invoices itself;
// these are stored as data/supplier-invoices/<invoice id>-<file id>.<ext>.
// Additive and idempotent.
export async function migrate124(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS supplier_invoice_files (
    id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invoice_id  BIGINT UNSIGNED NOT NULL,
    file_name   VARCHAR(160) NOT NULL,
    file_ext    VARCHAR(8) NOT NULL,
    file_mime   VARCHAR(60) NOT NULL,
    file_size   INT UNSIGNED NOT NULL,
    file_sha256 CHAR(64) NOT NULL,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by  VARCHAR(32) NULL,
    INDEX idx_invoice (invoice_id),
    INDEX idx_sha (file_sha256)
  )`);
}
