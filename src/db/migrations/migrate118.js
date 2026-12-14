// support.notify_template: the name of the Meta-approved WhatsApp template that
// carries a support notice to a superadmin who has not written to the line in the
// last 24 hours (services/supportNotify.js, scripts/wa-template.mjs). Empty until
// Meta approves the template — such an admin then gets the notice by email, as
// before. Additive and idempotent.
export async function migrate118(conn) {
  await conn.query(
    `INSERT IGNORE INTO settings (setting_key, setting_value, description) VALUES
     ('support.notify_template', '', 'שם תבנית הוואטסאפ המאושרת במטא להתראות על פניות (zimna_support_alert). ריק = מנהל שלא כתב לקו ב-24 השעות האחרונות מקבל את ההתראה באימייל. למלא רק אחרי שמטא אישרה את התבנית')`);
}
