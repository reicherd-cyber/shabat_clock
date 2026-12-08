// nlu_usage.kb_version: which knowledge base a support answer was written from
// (a short hash of the assistant's instructions, services/support.js). A repeated
// question is answered from a stored answer only when that answer came from the
// knowledge the server runs NOW — an edit to the knowledge retires the old answers
// by itself, on every server, whenever each one starts running it. NULL = written
// before this column (never reused). Additive and idempotent.
export async function migrate109(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'nlu_usage' AND column_name = 'kb_version'",
  );
  if (!r.length) await conn.query('ALTER TABLE nlu_usage ADD COLUMN kb_version CHAR(12) NULL');
}
