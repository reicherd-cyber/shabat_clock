// crm_payments.refund_*: the money of a card payment given back to the card through
// Cardcom (services/cardcom.js refundCardPayment), done together with cancelling the
// payment's invoice. refund_state 'issuing' = a refund was sent and its answer was lost
// (the refund MAY exist — check in Cardcom); 'done' = Cardcom confirmed it, and
// refund_tx_id is Cardcom's number of the refund transaction. Additive and idempotent.
const hasColumn = async (conn, table, column) => {
  const [r] = await conn.query(
    'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column],
  );
  return r.length > 0;
};

export async function migrate125(conn) {
  if (!(await hasColumn(conn, 'crm_payments', 'refund_state'))) {
    await conn.query(`ALTER TABLE crm_payments
      ADD COLUMN refund_state VARCHAR(10) NULL,
      ADD COLUMN refund_tx_id BIGINT UNSIGNED NULL,
      ADD COLUMN refund_at DATETIME NULL,
      ADD COLUMN refund_by VARCHAR(32) NULL`);
  }
}
