// secretary_shortcuts: the WhatsApp secretary's shortcut base
// (services/secretaryShortcuts.js). One row per question as the admin words it
// (text_norm, normalized) → the single read tool and the fixed arguments it led
// to. `seen` = how many times these words led to this plan (a shortcut works from
// the second time); `conflicts` = how many times the same words led elsewhere
// (blocked from the second); `hits` = how many times it answered without the full
// model. Nothing here is customer data: only the admin's own questions.
// Additive and idempotent.
export async function migrate116(conn) {
  await conn.query(`CREATE TABLE IF NOT EXISTS secretary_shortcuts (
    id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    text_norm    VARCHAR(200) NOT NULL,
    tool         VARCHAR(60) NOT NULL,
    args         VARCHAR(500) NOT NULL DEFAULT '{}',
    seen         INT NOT NULL DEFAULT 1,
    conflicts    INT NOT NULL DEFAULT 0,
    hits         INT NOT NULL DEFAULT 0,
    last_used_at DATETIME NULL,
    created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_shortcut_text (text_norm)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}
