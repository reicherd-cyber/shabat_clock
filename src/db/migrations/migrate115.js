// secretary_memos: what the WhatsApp secretary keeps for a superadmin beyond the
// office records (services/secretaryPersonal.js) — things to remember ('note':
// a supplier's number, a preference) and timed reminders ('reminder': a message
// sent to the admin's WhatsApp at due_at, UTC). Removal is soft (deleted_at).
// attempts: failed sends so far (a failed reminder is retried, then reported).
// origin: the server that took the reminder — the dev database is a nightly copy
// of production, and a copied reminder must not be sent a second time from there.
// Additive and idempotent.
export async function migrate115(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS secretary_memos (
    id         BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    admin_id   BIGINT UNSIGNED NOT NULL,
    kind       ENUM('note','reminder') NOT NULL,
    body       VARCHAR(1000) NOT NULL,
    due_at     DATETIME NULL,
    sent_at    DATETIME NULL,
    sent_via   VARCHAR(20) NULL,
    attempts   INT NOT NULL DEFAULT 0,
    origin     VARCHAR(120) NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME NULL,
    KEY idx_memo_admin (admin_id, kind, deleted_at),
    KEY idx_memo_due (kind, sent_at, due_at),
    FOREIGN KEY (admin_id) REFERENCES admins(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  for (const [col, ddl] of [['attempts', 'INT NOT NULL DEFAULT 0'], ['origin', 'VARCHAR(120) NULL']]) {
    const [c] = await conn.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'secretary_memos' AND column_name = ?", [col]);
    if (!c.length) await conn.query(`ALTER TABLE secretary_memos ADD COLUMN ${col} ${ddl}`);
  }
}
