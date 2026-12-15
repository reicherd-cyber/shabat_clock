// SUMIT ↔ Tax Authority connection: the date it is valid until (as shown on Sumit's
// "חיבור לרשות המסים" screen) and the day the office was last reminded about it
// (services/sumitTaxLink.js). The first connection was made on 2026-12-15 and is valid
// until 2027-03-15. Additive and idempotent.
export async function migrate121(conn) {
  await conn.query(
    `INSERT IGNORE INTO settings (setting_key, setting_value, description) VALUES
     ('sumit.tax_link_until', '2027-03-15', 'עד איזה תאריך החיבור של סאמיט לרשות המסים בתוקף (YYYY-MM-DD), כפי שמופיע בסאמיט ← הגדרות ← חיבור לרשות המסים. המערכת מזכירה למנהלים לפני שהוא פג. לעדכן אחרי כל חידוש'),
     ('sumit.tax_link_reminded', '', 'היום האחרון שבו נשלחה תזכורת על חידוש החיבור לרשות המסים (מתעדכן לבד)')`);
}
