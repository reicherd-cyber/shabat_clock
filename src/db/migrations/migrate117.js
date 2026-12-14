// support.notify_whatsapp: the switch of the WhatsApp message the superadmins get
// for every incoming support request (services/supportNotify.js). On by default
// (the owner asked for it, 2026-12-14); '0' turns it off. Additive and idempotent.
export async function migrate117(conn) {
  await conn.query(
    `INSERT IGNORE INTO settings (setting_key, setting_value, description) VALUES
     ('support.notify_whatsapp', '1', 'הודעת וואטסאפ למנהלי-העל על כל פנייה נכנסת לתמיכה (אתר, טלפון, וואטסאפ) ועל תשובת לקוח בפנייה: 1 = פעיל, 0 = כבוי. מי שלא כתב לקו ב-24 השעות האחרונות מקבל אימייל במקום')`);
}
