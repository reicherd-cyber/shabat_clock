// SUMIT's connection to the Tax Authority (חשבוניות ישראל — the allocation number on
// every tax invoice, and online reporting) is granted for about three months at a time
// and then simply stops working. Sumit has no API that says when; the date shown on its
// "חיבור לרשות המסים" screen is kept here as a setting (sumit.tax_link_until), and the
// superadmins are reminded before it runs out — and every day once it has.
// After renewing in Sumit, the office updates the date in the settings page.
import { query } from '../db/pool.js';
import { getSetting } from './settings.js';
import { invoiceProvider } from './invoiceProvider.js';
import { sumitMode } from './sumit.js';

const REMIND_ON = new Set([21, 14, 7, 3, 2, 1, 0]); // days left
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const dayNumber = (ymd) => Math.round(Date.UTC(...ymd.split('-').map((n, i) => (i === 1 ? Number(n) - 1 : Number(n)))) / 86_400_000);
const he = (ymd) => ymd.split('-').reverse().join('/');

// Pure: is a reminder due today? null, or { days, subject, text }.
export function taxLinkReminder(validUntil, today) {
  if (!isDate(validUntil) || !isDate(today)) return null;
  const days = dayNumber(validUntil) - dayNumber(today);
  if (days >= 0 && !REMIND_ON.has(days)) return null;
  const how = 'כניסה לסאמיט ← הגדרות ← חיבור לרשות המסים ← ״חידוש תוקף החיבור״, והתחברות עם המשתמש של רשות המסים.\nאחרי החידוש: לעדכן בזימנא את התאריך החדש (הגדרות ← sumit.tax_link_until).';
  if (days < 0) {
    return {
      days, subject: 'החיבור של סאמיט לרשות המסים פג — חשבוניות יוצאות בלי מספר הקצאה',
      text: `תוקף החיבור של סאמיט לרשות המסים הסתיים ב-${he(validUntil)} (לפני ${-days} ימים).\nעד שיחודש, חשבוניות מס אינן מקבלות מספר הקצאה ודיווחים מקוונים אינם משודרים.\n\n${how}`,
    };
  }
  const when = days === 0 ? 'היום' : days === 1 ? 'מחר' : `בעוד ${days} ימים`;
  return {
    days, subject: `לחדש את החיבור של סאמיט לרשות המסים — פג ${when}`,
    text: `תוקף החיבור של סאמיט לרשות המסים מסתיים ${when} (${he(validUntil)}).\nבלי חידוש, חשבוניות מס יפסיקו לקבל מספר הקצאה.\n\n${how}`,
  };
}

// Once a day (scheduler/tick.js). Only where real documents are issued by Sumit; one
// reminder per day at most, remembered in settings so a restart does not repeat it.
export async function runTaxLinkReminder(today) {
  if (invoiceProvider() !== 'sumit' || sumitMode() !== 'live') return null;
  const r = taxLinkReminder(String(await getSetting('sumit.tax_link_until', '')).trim(), today);
  if (!r) return null;
  const mark = await query("UPDATE settings SET setting_value = ? WHERE setting_key = 'sumit.tax_link_reminded' AND setting_value <> ?", [today, today]);
  if (!mark.affectedRows) return null; // already told today (or the setting row is missing)
  const { alertAdmins } = await import('../monitor/health.js');
  await alertAdmins(`sumit_tax_link:${today}`, r.subject, r.text);
  return r;
}
