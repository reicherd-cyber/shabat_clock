// call_logs.outcome gains 'service': the caller finished at the service desk
// (שירות לקוחות — the assistant helped, or the coming-week summary was heard). The
// code has written it since the service menu shipped, but the ENUM never listed it,
// so the UPDATE failed and the call ended on a server error right after the
// caller pressed "yes, that helped". Additive (existing values untouched), idempotent.
export async function migrate108(conn) {
  const [[c]] = await conn.query(
    "SELECT COLUMN_TYPE AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'call_logs' AND column_name = 'outcome'",
  );
  if (String(c?.t || '').includes("'service'")) return;
  await conn.query(`ALTER TABLE call_logs
    MODIFY outcome ENUM('command','schedule','status','auth_fail','abandoned','info','voicemail','agent','service') NULL`);
}
