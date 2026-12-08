// crm_orders.proforma_sent_at: when the office first sent (or shared) the order's
// proforma. The customer's own orders page shows the document only from then on —
// issuing one to look at it must not put it in front of the customer. Cleared with
// the rest of proforma_* when a new one is issued or the order's content changes.
// Additive and idempotent.
export async function migrate111(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'crm_orders' AND column_name = 'proforma_sent_at'",
  );
  if (!r.length) await conn.query('ALTER TABLE crm_orders ADD COLUMN proforma_sent_at DATETIME NULL');
}
