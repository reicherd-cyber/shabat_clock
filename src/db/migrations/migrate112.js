// crm_quotes — הצעת מחיר: a price offer the office writes for a sales card, before
// there is any order. Zimna's own document (a quote is not a tax document, so it
// needs neither Cardcom nor the accounting software): the customer opens it on a
// public page by its unguessable token (/quote/<token>), and approving it — by the
// customer on that page, or by the office — writes a normal crm_orders row
// (order_id). The quote number IS the id; this table starts counting at 1001 and
// migration 113 raises that to the owner's chosen first number, 15753. Soft statuses only, stamped like the
// other CRM tables. Additive and idempotent.
export const FIRST_QUOTE_NUMBER = 1001;

export async function migrate112(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS crm_quotes (
    id          BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    lead_id     BIGINT UNSIGNED NOT NULL,
    description VARCHAR(255) NOT NULL,
    items       TEXT NULL,
    amount      DECIMAL(10,2) NOT NULL DEFAULT 0,
    notes       VARCHAR(255) NULL,
    valid_until DATE NULL,
    status      ENUM('open','approved','cancelled') NOT NULL DEFAULT 'open',
    token       CHAR(32) NOT NULL,
    sent_at     DATETIME NULL,
    approved_at DATETIME NULL,
    approved_by VARCHAR(32) NULL,
    order_id    BIGINT UNSIGNED NULL,
    created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  DATETIME NULL,
    created_by  VARCHAR(32) NULL,
    updated_by  VARCHAR(32) NULL,
    deleted_at  DATETIME NULL,
    UNIQUE KEY uq_quote_token (token),
    INDEX idx_quote_lead (lead_id, id),
    CONSTRAINT fk_crm_quote_lead FOREIGN KEY (lead_id) REFERENCES crm_leads(id)
  ) AUTO_INCREMENT = ${FIRST_QUOTE_NUMBER}`);
}
