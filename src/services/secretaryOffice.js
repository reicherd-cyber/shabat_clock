// The rest of the office keys for the WhatsApp secretary (2026-12-13): what the
// admin panel offers a superadmin beyond sales and the ledger — customer
// accounts, any customer's devices / channels / schedules, stock, quotes,
// email / WhatsApp / a call to a customer, the system settings and the logs.
// services/secretary.js owns the conversation and the confirm; this file only
// adds tools to it, under the same rules:
//   • a read answers at once; a write is recorded as a proposal, read back in
//     words generated HERE, and run only on the admin's yes;
//   • prepareOffice() runs when a write is proposed: it checks the target
//     exists and attaches what the read-back needs from the database (names,
//     the interpreted device actions, a quote's version, a setting's current
//     value) under keys the model cannot set itself;
//   • every write goes through the same service functions as the admin panel,
//     stamped 'admin:<id>' and written to the action log.
// Left out on purpose (the panel, behind its own login, keeps them): admin
// accounts and their second factor, customers' PINs, impersonation, device
// secrets and installer files, phone recordings and voices, tax documents and
// card payments, the database browser.
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logAction } from './audit.js';
import { normalizePhone, isValidIsraeliPhone } from './phone.js';
import { getSetting, listSettings, putSettings } from './settings.js';

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const N = (description) => ({ type: 'number', description });
const I = (description) => ({ type: 'integer', description });
const B = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required });

const ils = (n) => `₪${Number(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })}`;
const short = (v, n = 80) => { const s = String(v ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
const need = (v, what) => { if (!Number.isInteger(Number(v)) || Number(v) <= 0) throw new Error(`${what} חסר או לא תקין`); return Number(v); };
const lim = (v, def, max) => Math.min(max, Math.max(1, Number(v) || def));
const baseUrl = () => String(env.publicUrl).replace(/\/+$/, '');
const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
// Plain words → the email body: a paragraph per blank line, a line break per line. Pure.
export const textToHtml = (t) => String(t || '').trim().split(/\n{2,}/).map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const OFFICE_TOOLS = [
  // ── reads ──
  { name: 'list_customers', description: 'רשימת חשבונות הלקוח במערכת (users): שם, טלפונים, אימייל, סטטוס, כמה מכשירים. לסינון לפי סטטוס או חיפוש חופשי.',
    input_schema: obj({ status: S('active / suspended (אופציונלי)', { enum: ['active', 'suspended'] }), q: S('שם, טלפון או אימייל (אופציונלי)'), limit: I('עד 60') }) },
  { name: 'customer_schedules', description: 'התזמונים והתוכניות של לקוח: ערוץ, ימים ושעות, פעיל/מושבת.',
    input_schema: obj({ user_id: I('מזהה הלקוח (users.id)') }, ['user_id']) },
  { name: 'list_devices', description: 'מכשירי המערכת: כולם, המנותקים, אלה עם שגיאת סנכרון, המושבתים, או של לקוח אחד.',
    input_schema: obj({ only: S('all (ברירת מחדל) / offline / sync_error / disabled', { enum: ['all', 'offline', 'sync_error', 'disabled'] }), user_id: I('לקוח אחד (אופציונלי)') }) },
  { name: 'device_details', description: 'מכשיר אחד במלואו: בעלים, MAC, קושחה, חיבור, סנכרון, הערוצים עם הקודים והמצב, ואם הוא מנותק — אבחון הסיבה.',
    input_schema: obj({ device_id: I('מזהה המכשיר') }, ['device_id']) },
  { name: 'stock', description: 'מלאי המכשירים שהוכנו: פנויים לשיוך, תקולים, ומה שויך לאחרונה.',
    input_schema: obj({}) },
  { name: 'activity_history', description: 'היסטוריית פעילות: פקודות (הדלקה/כיבוי, מקור, הצליח/נכשל) ושיחות טלפון נכנסות — של לקוח אחד או של כל המערכת.',
    input_schema: obj({ user_id: I('לקוח אחד (אופציונלי)'), type: S('cmd = פקודות, call = שיחות (אופציונלי)', { enum: ['cmd', 'call'] }), status: S('לפקודות: failed / acked / pending (אופציונלי)'), phone: S('לשיחות: מספר (אופציונלי)'), hours: I('כמה שעות אחורה (ברירת מחדל 48)'), limit: I('עד 40') }) },
  { name: 'list_orders', description: 'הזמנות ב-CRM לפי סטטוס (גם סופקו / בוטלו / הכול), לליד אחד או בחיפוש, עם מה ששולם.',
    input_schema: obj({ status: S('open / delivered / cancelled / all (ברירת מחדל all)', { enum: ['open', 'delivered', 'cancelled', 'all'] }), lead_id: I('ליד אחד (אופציונלי)'), q: S('חיפוש בשם או בתיאור (אופציונלי)'), limit: I('עד 40') }) },
  { name: 'list_quotes', description: 'הצעות מחיר: פתוחות / מאושרות / מבוטלות, עם הקישור ללקוח.',
    input_schema: obj({ lead_id: I('ליד אחד (אופציונלי)'), status: S('open / approved / cancelled (אופציונלי)', { enum: ['open', 'approved', 'cancelled'] }) }) },
  { name: 'whatsapp_log', description: 'הודעות הוואטסאפ של הלקוחות עם הבוט (נכנסות ויוצאות) — של מספר אחד או האחרונות בכלל.',
    input_schema: obj({ phone: S('מספר אחד (אופציונלי)'), q: S('חיפוש בתוכן (אופציונלי)'), hours: I('כמה שעות אחורה (ברירת מחדל 72)'), limit: I('עד 40') }) },
  { name: 'email_log', description: 'יומן האימיילים שהמערכת שלחה: למי, נושא, נשלח/נכשל.',
    input_schema: obj({ q: S('כתובת, נושא או שם (אופציונלי)'), only_failed: B('רק שנכשלו'), limit: I('עד 30') }) },
  { name: 'action_log', description: 'יומן הפעולות של המערכת: מי שינה מה ומתי (מנהלים, לקוחות, טלפון, וואטסאפ).',
    input_schema: obj({ entity: S('סוג הרשומה: user / device / relay / schedule / crm_order / settings … (אופציונלי)'), entity_id: I('מזהה הרשומה (אופציונלי)'), action: S('שם הפעולה (אופציונלי)'), hours: I('כמה שעות אחורה (ברירת מחדל 48)'), limit: I('עד 40') }) },
  { name: 'get_settings', description: 'הגדרות המערכת (מפתח, ערך, הסבר) לפי חיפוש במפתח או בהסבר — למשל "whatsapp", "ivr.emergency", "tts".',
    input_schema: obj({ q: S('חלק ממפתח או מההסבר') }, ['q']) },
  { name: 'list_admins', description: 'מנהלי המערכת: שם, תפקיד, פעיל, כניסה אחרונה.',
    input_schema: obj({}) },
  { name: 'contact_card', description: 'כרטיס לקוח מאוחד לאדם אחד: כל השיחות, הוואטסאפ, הפניות, ההזמנות והמכשירים שלו על ציר זמן אחד. לפי חשבון, ליד או מספר טלפון.',
    input_schema: obj({ user_id: I('חשבון לקוח (אופציונלי)'), lead_id: I('ליד (אופציונלי)'), phone: S('מספר טלפון (אופציונלי)') }) },

  // ── writes (each one is read back and runs only on the admin's yes) ──
  { name: 'update_customer', description: 'עדכון חשבון לקוח: שם, הערות, אימייל הכניסה, השעיה (status=suspended) או החזרה לפעילות (active), חיוב קוד בטלפון, הוספת מספר טלפון או הסרת מספר.',
    input_schema: obj({ user_id: I('מזהה הלקוח'), full_name: S('שם חדש'), notes: S('הערות'), email: S('אימייל Google לכניסה ("" למחיקה)'), status: S('סטטוס', { enum: ['active', 'suspended'] }), require_pin: B('לדרוש קוד אישי בטלפון'), add_phone: S('מספר להוסיף לחשבון'), remove_phone: S('מספר להסיר מהחשבון') }, ['user_id']) },
  { name: 'customer_devices_command', description: 'פקודה למכשירים של לקוח כלשהו, במילים: הדלקה/כיבוי עכשיו, תזמון חד-פעמי או קבוע, מחיקת תזמון, עצירה/הפעלה של תוכנית ("כבה את הדוד", "הדלק את הסלון כל יום שישי ב-16:00"). המערכת מפרשת ומקריאה למנהל בדיוק מה יבוצע.',
    input_schema: obj({ user_id: I('מזהה הלקוח (users.id)'), text: S('הפקודה במילים, כפי שנאמרה, בלי שם הלקוח') }, ['user_id', 'text']) },
  { name: 'update_device', description: 'עדכון מכשיר: שם, השבתה (is_enabled=false — הסרה רכה שניתנת לשחזור) או שחזור (true), השתקת התראות.',
    input_schema: obj({ device_id: I('מזהה המכשיר'), name: S('שם חדש'), is_enabled: B('false = השבתה, true = שחזור'), mute_alerts: B('השתקת התראות על המכשיר') }, ['device_id']) },
  { name: 'return_device_to_stock', description: 'החזרת מכשיר של לקוח למלאי (המכשיר מושבת אצל הלקוח והיחידה חוזרת למלאי; ניתן לשחזור).',
    input_schema: obj({ device_id: I('מזהה המכשיר') }, ['device_id']) },
  { name: 'transfer_device', description: 'העברת מכשיר (עם הערוצים והתזמונים שלו) לחשבון לקוח אחר. קודי טלפון שמתנגשים אצל היעד מוחלפים בקודים הפנויים הבאים.',
    input_schema: obj({ device_id: I('מזהה המכשיר'), user_id: I('הלקוח שמקבל את המכשיר') }, ['device_id', 'user_id']) },
  { name: 'replace_device_hardware', description: 'החלפת חומרה: היחידה אצל הלקוח התקלקלה ומוחלפת ביחידה מהמלאי (לפי MAC) עם אותו מספר ערוצים — הערוצים, הקודים והתזמונים נשמרים.',
    input_schema: obj({ device_id: I('המכשיר שמוחלף'), mac: S('MAC של היחידה החדשה מהמלאי'), note: S('מה קרה ליחידה הישנה (אופציונלי)') }, ['device_id', 'mac']) },
  { name: 'update_channel', description: 'עדכון ערוץ (ממסר) של לקוח: שם, קוד הטלפון שלו (1-999), השבתה או הפעלה. המזהה מ-customer_details / device_details.',
    input_schema: obj({ relay_id: I('מזהה הערוץ'), name: S('שם חדש'), ivr_digit: I('קוד טלפון חדש'), is_enabled: B('false = השבתה, true = הפעלה'), force: B('true = להשבית גם אם יש לערוץ תזמונים פעילים (הם יושבתו)') }, ['relay_id']) },
  { name: 'update_schedule', description: 'תזמון אחד של לקוח: השבתה / הפעלה (is_enabled) או מחיקה (deleted=true). המזהה מ-customer_schedules. לתזמון חדש — customer_devices_command.',
    input_schema: obj({ schedule_id: I('מזהה התזמון'), is_enabled: B('פעיל / מושבת'), deleted: B('true = מחיקה') }, ['schedule_id']) },
  { name: 'update_ticket', description: 'שינוי סטטוס פנייה בתיבת התמיכה בלי לענות: closed = סגירה, read = נקראה, new = פתיחה מחדש.',
    input_schema: obj({ ticket_id: I('מזהה הפנייה'), status: S('סטטוס', { enum: ['new', 'read', 'closed'] }) }, ['ticket_id', 'status']) },
  { name: 'send_email', description: 'שליחת אימייל מזימנא ללקוח אחד (user_id) או לכל הלקוחות (to_all=true — דיוור), בנוסח שהמנהל הכתיב.',
    input_schema: obj({ user_id: I('לקוח אחד'), to_all: B('true = לכל הלקוחות'), subject: S('נושא'), body: S('תוכן ההודעה, טקסט רגיל') }, ['subject', 'body']) },
  { name: 'send_whatsapp', description: 'הודעת וואטסאפ מהקו של זימנא ללקוח (לפי user_id או מספר), בנוסח שהמנהל הכתיב. מגיעה רק אם הלקוח כתב לנו ב-24 השעות האחרונות.',
    input_schema: obj({ user_id: I('לקוח (אופציונלי)'), phone: S('מספר (אם אין user_id)'), text: S('נוסח ההודעה') }, ['text']) },
  { name: 'call_customer', description: 'חיוג דרך המערכת ללקוח או לכל מספר ישראלי אחר (עסק, ספק, מסעדה): הטלפון של המנהל מצלצל, וכשהוא עונה המערכת מחברת אותו לשם (הצד השני רואה את המספר של זימנא; השיחה מוקלטת).',
    input_schema: obj({ phone: S('המספר לחיוג'), label: S('למי מתקשרים כשזה לא לקוח — שם העסק או האדם, כפי שנמצא (למשל "פיצה דומינוס נווה שאנן")'), user_id: I('חשבון הלקוח (אופציונלי)'), lead_id: I('הליד (אופציונלי)') }, ['phone']) },
  { name: 'open_lead_for_customer', description: 'פתיחת (או איתור) כרטיס המכירות של חשבון לקוח קיים, כדי לרשום לו הזמנה או הצעת מחיר. מחזיר lead_id.',
    input_schema: obj({ user_id: I('מזהה חשבון הלקוח') }, ['user_id']) },
  { name: 'create_quote', description: 'הצעת מחיר לליד (לפני הזמנה): תיאור וסכום כולל מע״מ. מחזיר קישור שהלקוח פותח ומאשר.',
    input_schema: obj({ lead_id: I('מזהה הליד'), description: S('מה מוצע'), amount: N('הסכום בשקלים, כולל מע״מ'), valid_until: S('בתוקף עד YYYY-MM-DD (אופציונלי)'), notes: S('הערה (אופציונלי)') }, ['lead_id', 'description', 'amount']) },
  { name: 'update_quote', description: 'עדכון הצעת מחיר שעוד לא אושרה: תיאור, סכום, תוקף, הערה, ביטול (status=cancelled) או שחזור (open).',
    input_schema: obj({ quote_id: I('מזהה ההצעה'), description: S('תיאור'), amount: N('סכום'), valid_until: S('YYYY-MM-DD'), notes: S('הערה'), status: S('סטטוס', { enum: ['open', 'cancelled'] }) }, ['quote_id']) },
  { name: 'send_quote', description: 'שליחת הצעת מחיר ללקוח: via=email (לאימייל שבכרטיס או לכתובת אחרת), whatsapp (למספר שבכרטיס), או link (רק לסמן שנשלחה ולקבל את הקישור כדי להעביר לבד).',
    input_schema: obj({ quote_id: I('מזהה ההצעה'), via: S('ערוץ', { enum: ['email', 'whatsapp', 'link'] }), email: S('כתובת אחרת (אופציונלי)') }, ['quote_id', 'via']) },
  { name: 'approve_quote', description: 'אישור הצעת מחיר בשם הלקוח (הסכים בטלפון / פנים אל פנים) — ההצעה הופכת להזמנה.',
    input_schema: obj({ quote_id: I('מזהה ההצעה') }, ['quote_id']) },
  { name: 'order_pay_link', description: 'קישור התשלום בכרטיס אשראי של הזמנה, להעברה ללקוח (רק כשתשלום בכרטיס פעיל בשרת).',
    input_schema: obj({ order_id: I('מזהה ההזמנה') }, ['order_id']) },
  { name: 'update_setting', description: 'שינוי הגדרת מערכת קיימת (מפתח מ-get_settings) — נוסחי הודעות, רשימות מספרים, מתגים. הערך הנוכחי והחדש מוקראים למנהל לפני הביצוע.',
    input_schema: obj({ key: S('מפתח ההגדרה, בדיוק כפי שהוא'), value: S('הערך החדש') }, ['key', 'value']) },
];

// Settings the secretary neither shows nor changes: the guardian's and the
// login's own switches, the mark of a copied database, the system's bookkeeping
// ("last sent on…"), and anything that looks like a secret. The panel keeps them. Pure.
export const protectedSetting = (key) => /^(security|sandbox)\./i.test(String(key || '')) || /(^|[._])last_/i.test(String(key || '')) || /secret(?!ary)|token|passw|api_?key|private/i.test(String(key || ''));
// Settings the secretary shows but does not change: the lists that decide who
// reaches which feature (…_phones: the secretary itself, the dev-forward list, the
// service line), the emergency on-call roster and the ignored senders. A slip in
// one of these locks an admin out or reroutes a phone; they are edited in the panel. Pure.
export const lockedSetting = (key) => protectedSetting(key) || /_phones$|^ivr\.emergency_|ignore_senders$/i.test(String(key || ''));

// WhatsApp delivers a free-form message only within 24 hours of the person's last
// message to us; outside that window the API still answers "accepted" and the
// message is dropped later. So a send is refused up front unless the person wrote
// recently — never reported as sent on the API's word alone.
const WHATSAPP_WINDOW_MS = 23.5 * 3600_000;
async function assertWhatsappWindow(phone) {
  const [r] = await query("SELECT MAX(created_at) AS t FROM whatsapp_messages WHERE phone = ? AND direction = 'in'", [phone]);
  if (!r?.t || Date.now() - new Date(r.t).getTime() > WHATSAPP_WINDOW_MS) {
    throw new Error(`אי אפשר לשלוח וואטסאפ אל ${phone}: הוא לא כתב לנו ב-24 השעות האחרונות, ווואטסאפ לא ימסור את ההודעה. להציע למנהל אימייל או שיחה במקום`);
  }
}
// The numbers of the OTHER superadmins: their chats with the secretary are their own.
async function otherAdminPhones(ctx) {
  const rows = await query('SELECT phone FROM admins WHERE phone IS NOT NULL AND phone <> ?', [ctx.phone || '']);
  return rows.map((r) => r.phone).filter(Boolean);
}
// 8. A change that changes nothing is refused when proposed, not after the admin's yes.
const CHANGE_FIELDS = {
  update_customer: ['full_name', 'notes', 'email', 'status', 'require_pin', 'add_phone', 'remove_phone'],
  update_device: ['name', 'is_enabled', 'mute_alerts'],
  update_channel: ['name', 'ivr_digit', 'is_enabled'],
  update_schedule: ['is_enabled', 'deleted'],
  update_quote: ['description', 'amount', 'valid_until', 'notes', 'status'],
};
export const hasChange = (name, input) => !CHANGE_FIELDS[name] || CHANGE_FIELDS[name].some((k) => input?.[k] !== undefined && !(k === 'deleted' && input[k] !== true));

export const OFFICE_READS = new Set(['list_customers', 'customer_schedules', 'list_devices', 'device_details', 'stock', 'activity_history', 'list_orders', 'list_quotes', 'whatsapp_log', 'email_log', 'action_log', 'get_settings', 'list_admins', 'contact_card']);
const OFFICE_NAMES = new Set(OFFICE_TOOLS.map((t) => t.name));
export const isOfficeTool = (name) => OFFICE_NAMES.has(name);
export const OFFICE_DRY_IDS = { open_lead_for_customer: 'lead_id', create_quote: 'quote_id', approve_quote: 'order_id' };

// ── what a proposal needs from the database before it is read back ────
const userRow = async (id) => { const [u] = await query('SELECT id, full_name, email, status FROM users WHERE id = ?', [id]); if (!u) throw new Error(`אין חשבון לקוח #${id}`); return u; };
const deviceRow = async (id) => {
  const [d] = await query('SELECT d.id, d.name, d.user_id, u.full_name AS owner FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?', [id]);
  if (!d) throw new Error(`אין מכשיר #${id}`);
  return d;
};
const quoteLabel = (q) => `${q.lead_name} — ${q.description}, ${ils(q.amount)}`;

// Runs when the model asks for a write. Returns the arguments to record: the
// model's own, minus anything it tried to put under the server's keys, plus what
// the server looked up. A throw refuses the proposal and the model hears why.
// A negative id is a record the same message creates — nothing to look up yet.
const SERVER_KEYS = ['actions', 'tz', 'clarification', 'version', 'old', 'recipients'];
export async function prepareOffice(name, input, ctx) {
  const i = Object.fromEntries(Object.entries(input || {}).filter(([k]) => !k.startsWith('_') && !SERVER_KEYS.includes(k)));
  const real = (v) => Number.isInteger(Number(v)) && Number(v) > 0;
  if (!hasChange(name, i)) throw new Error('לא נאמר מה לשנות — לקרוא לכלי עם השדה שמשתנה, או לשאול את המנהל');
  switch (name) {
    case 'update_customer':
    case 'open_lead_for_customer':
      if (real(i.user_id)) i._t = (await userRow(Number(i.user_id))).full_name;
      return i;
    case 'customer_devices_command': {
      if (!real(i.user_id)) throw new Error('פקודה למכשירים אפשרית רק לחשבון לקוח קיים — קודם לפתוח את החשבון ולשייך מכשיר');
      const u = await userRow(Number(i.user_id));
      const { interpretCommand } = await import('./nlu.js');
      const interp = await interpretCommand({ userId: u.id, text: String(i.text || ''), phone: ctx.phone, source: ctx.source });
      if (!interp.understood || !interp.actions?.length) throw new Error(interp.clarification || 'הפקודה לא הובנה — לנסח אחרת או לשאול את המנהל');
      return { user_id: u.id, text: String(i.text || '').slice(0, 500), _t: u.full_name, actions: interp.actions, tz: interp.tz, clarification: interp.clarification || null };
    }
    case 'update_device':
    case 'return_device_to_stock':
    case 'replace_device_hardware': {
      const d = await deviceRow(need(i.device_id, 'device_id'));
      return { ...i, _t: `${d.name} של ${d.owner}` };
    }
    case 'transfer_device': {
      const d = await deviceRow(need(i.device_id, 'device_id'));
      i._t = `${d.name} של ${d.owner}`;
      if (real(i.user_id)) i._to = (await userRow(Number(i.user_id))).full_name;
      return i;
    }
    case 'update_channel': {
      const [r] = await query('SELECT r.name, u.full_name AS owner FROM relays r JOIN users u ON u.id = r.user_id WHERE r.id = ? AND r.deleted_at IS NULL', [need(i.relay_id, 'relay_id')]);
      if (!r) throw new Error(`אין ערוץ #${i.relay_id}`);
      return { ...i, _t: `${r.name} של ${r.owner}` };
    }
    case 'update_schedule': {
      const [s] = await query(
        `SELECT r.name AS relay, u.full_name AS owner, TIME_FORMAT(s.on_time,'%H:%i') AS on_t, TIME_FORMAT(s.off_time,'%H:%i') AS off_t
           FROM schedules s JOIN relays r ON r.id = s.relay_id LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.deleted_at IS NULL`, [need(i.schedule_id, 'schedule_id')]);
      if (!s) throw new Error(`אין תזמון #${i.schedule_id}`);
      return { ...i, _t: `${s.relay}${s.on_t ? ` הדלקה ${s.on_t}` : ''}${s.off_t ? ` כיבוי ${s.off_t}` : ''} (${s.owner || '—'})` };
    }
    case 'send_email': {
      if (i.to_all === true) {
        const { broadcastRecipientCount } = await import('./email.js');
        return { ...i, subject: String(i.subject || '').trim().slice(0, 200), body: String(i.body || '').trim(), user_id: undefined, recipients: await broadcastRecipientCount() };
      }
      const u = await userRow(need(i.user_id, 'user_id'));
      if (!u.email) throw new Error(`ל${u.full_name} אין כתובת אימייל בחשבון`);
      return { ...i, subject: String(i.subject || '').trim().slice(0, 200), body: String(i.body || '').trim(), _t: `${u.full_name} <${u.email}>` };
    }
    case 'send_whatsapp': {
      let phone = normalizePhone(String(i.phone || ''));
      if (real(i.user_id)) {
        const u = await userRow(Number(i.user_id));
        i._t = u.full_name;
        if (!phone) { const [p] = await query('SELECT phone FROM user_phones WHERE user_id = ? AND deleted_at IS NULL ORDER BY is_primary DESC, id LIMIT 1', [u.id]); phone = p?.phone || ''; }
      }
      if (!phone) throw new Error('חסר מספר טלפון לשליחה');
      const text = String(i.text || '').trim();
      if (!text) throw new Error('חסר נוסח להודעה');
      if (text.length > 3000) throw new Error('ההודעה ארוכה מדי לוואטסאפ (מעל 3,000 תווים) — לקצר או לשלוח באימייל');
      await assertWhatsappWindow(phone);
      return { ...i, phone, text };
    }
    case 'call_customer': {
      const phone = normalizePhone(String(i.phone || ''));
      if (!isValidIsraeliPhone(phone)) throw new Error('מספר הלקוח אינו תקין');
      if (real(i.user_id)) i._t = (await userRow(Number(i.user_id))).full_name;
      return { ...i, phone };
    }
    case 'create_quote':
      if (real(i.lead_id)) {
        const [l] = await query('SELECT name FROM crm_leads WHERE id = ? AND deleted_at IS NULL', [Number(i.lead_id)]);
        if (!l) throw new Error(`אין ליד #${i.lead_id}`);
        i._t = l.name;
      }
      return i;
    case 'update_quote':
    case 'send_quote':
    case 'approve_quote': {
      if (!real(i.quote_id)) throw new Error('הצעת המחיר עוד לא נוצרה — קודם לאשר את יצירתה, ואז לבקש את הפעולה הזאת');
      const { quoteWithLead } = await import('./quotes.js');
      const q = await quoteWithLead('q.id = ?', Number(i.quote_id));
      if (!q) throw new Error(`אין הצעת מחיר #${i.quote_id}`);
      if (name === 'send_quote' && i.via === 'whatsapp') {
        const to = normalizePhone(String(q.lead_phone || '').split(/[,\s]+/)[0]);
        if (!to) throw new Error('אין מספר טלפון בכרטיס המכירות');
        await assertWhatsappWindow(to);
      }
      // The approval is bound to the wording and the price read back now.
      return { ...i, _t: quoteLabel(q), ...(name === 'approve_quote' ? { version: q.version } : {}) };
    }
    case 'update_setting': {
      const key = String(i.key || '').trim();
      if (lockedSetting(key)) throw new Error(`ההגדרה ${key} קובעת אבטחה, הרשאות או ניתוב — משנים אותה רק בפאנל הניהול`);
      const [row] = await query('SELECT setting_value FROM settings WHERE setting_key = ?', [key]);
      if (!row) throw new Error(`אין הגדרה בשם ${key} — לחפש את המפתח המדויק עם get_settings`);
      return { key, value: String(i.value ?? ''), old: row.setting_value ?? '' };
    }
    default:
      return i;
  }
}

// ── read-backs and reports ───────────────────────────────────────────
const STATUS_HE = { active: 'פעיל', suspended: 'מושעה', new: 'חדשה', read: 'נקראה', closed: 'סגורה', open: 'פתוחה', cancelled: 'מבוטלת' };
const VIA_HE = { email: 'באימייל', whatsapp: 'בוואטסאפ', link: 'בקישור (סימון כנשלחה)' };
const yesNo = (v) => (v ? 'כן' : 'לא');

// The read-back line of one office proposal, from its recorded arguments. Pure.
// Returns null for a tool that is not one of these.
export function describeOfficeProposal(name, input, proposals = []) {
  const i = input || {};
  const user = (id) => i._t || (id < 0 ? proposals[-id - 1]?.input?.full_name : null) || `#${id}`;
  switch (name) {
    case 'update_customer': {
      const parts = [];
      if (i.full_name !== undefined) parts.push(`שם: ${i.full_name}`);
      if (i.status !== undefined) parts.push(i.status === 'suspended' ? 'השעיית החשבון' : 'החזרת החשבון לפעילות');
      if (i.email !== undefined) parts.push(`אימייל: ${i.email || '—'}`);
      if (i.notes !== undefined) parts.push(`הערות: ${i.notes || '—'}`);
      if (i.require_pin !== undefined) parts.push(`קוד אישי בטלפון: ${yesNo(i.require_pin)}`);
      if (i.add_phone) parts.push(`הוספת מספר ${i.add_phone}`);
      if (i.remove_phone) parts.push(`הסרת מספר ${i.remove_phone}`);
      return `עדכון חשבון הלקוח ${user(i.user_id)}: ${parts.join(', ') || '—'}`;
    }
    case 'customer_devices_command':
      return `אצל ${user(i.user_id)}: ${(i.actions || []).map((a) => a.summary).join('; ') || i.text}${i.clarification ? ` (${i.clarification})` : ''}`;
    case 'update_device': {
      const parts = [];
      if (i.name !== undefined) parts.push(`שם חדש: ${i.name}`);
      if (i.is_enabled !== undefined) parts.push(i.is_enabled ? 'שחזור המכשיר' : 'השבתת המכשיר');
      if (i.mute_alerts !== undefined) parts.push(i.mute_alerts ? 'השתקת התראות' : 'ביטול השתקת התראות');
      return `מכשיר #${i.device_id} (${i._t || ''}): ${parts.join(', ') || '—'}`;
    }
    case 'return_device_to_stock': return `החזרת מכשיר #${i.device_id} (${i._t || ''}) למלאי`;
    case 'transfer_device': return `העברת מכשיר #${i.device_id} (${i._t || ''}) ללקוח ${i._to || (i.user_id < 0 ? proposals[-i.user_id - 1]?.input?.full_name : null) || `#${i.user_id}`}`;
    case 'replace_device_hardware': return `החלפת החומרה של מכשיר #${i.device_id} (${i._t || ''}) ביחידה ${String(i.mac || '').toUpperCase()} מהמלאי${i.note ? ` — ${i.note}` : ''}`;
    case 'update_channel': {
      const parts = [];
      if (i.name !== undefined) parts.push(`שם חדש: ${i.name}`);
      if (i.ivr_digit !== undefined) parts.push(`קוד טלפון: ${i.ivr_digit}`);
      if (i.is_enabled !== undefined) parts.push(i.is_enabled ? 'הפעלת הערוץ' : `השבתת הערוץ${i.force ? ' יחד עם התזמונים שלו' : ''}`);
      return `ערוץ #${i.relay_id} (${i._t || ''}): ${parts.join(', ') || '—'}`;
    }
    case 'update_schedule': return `${i.deleted === true ? 'מחיקת' : i.is_enabled === false ? 'השבתת' : 'הפעלת'} תזמון #${i.schedule_id}: ${i._t || ''}`;
    case 'update_ticket': return `פנייה #${i.ticket_id}: סטטוס ${STATUS_HE[i.status] || i.status}`;
    case 'send_email': return `${i.to_all === true ? `אימייל לכל הלקוחות (${i.recipients ?? '?'} נמענים)` : `אימייל אל ${i._t || `לקוח #${i.user_id}`}`} — נושא: "${i.subject}"\n"${i.body}"`;
    case 'send_whatsapp': return `וואטסאפ אל ${i._t ? `${i._t} ` : ''}${i.phone || ''}: "${i.text}"`;
    case 'call_customer': return `חיוג אל ${i._t || i.label ? `${i._t || short(i.label, 60)} ` : ''}${i.phone} — הטלפון שלכם יצלצל ראשון`;
    case 'open_lead_for_customer': return `כרטיס מכירות לחשבון הלקוח ${user(i.user_id)}`;
    case 'create_quote': return `הצעת מחיר ל${i._t || (i.lead_id < 0 ? proposals[-i.lead_id - 1]?.input?.name || proposals[-i.lead_id - 1]?.input?._t : null) || `ליד #${i.lead_id}`}: ${i.description}, ${ils(i.amount)} כולל מע״מ${i.valid_until ? `, בתוקף עד ${i.valid_until}` : ''}`;
    case 'update_quote': {
      const parts = [];
      if (i.status !== undefined) parts.push(i.status === 'cancelled' ? 'ביטול' : 'שחזור');
      if (i.description !== undefined) parts.push(`תיאור: ${i.description}`);
      if (i.amount !== undefined) parts.push(`סכום: ${ils(i.amount)}`);
      if (i.valid_until !== undefined) parts.push(`בתוקף עד: ${i.valid_until || '—'}`);
      if (i.notes !== undefined) parts.push(`הערה: ${i.notes || '—'}`);
      return `הצעת מחיר #${i.quote_id} (${i._t || ''}): ${parts.join(', ') || '—'}`;
    }
    case 'send_quote': return `שליחת הצעת מחיר #${i.quote_id} (${i._t || ''}) ${VIA_HE[i.via] || i.via}${i.email ? ` אל ${i.email}` : ''}`;
    case 'approve_quote': return `אישור הצעת מחיר #${i.quote_id} (${i._t || ''}) ופתיחת הזמנה ממנה`;
    case 'order_pay_link': return `קישור תשלום בכרטיס להזמנה #${i.order_id}`;
    case 'update_setting': return `שינוי הגדרת מערכת ${i.key}:\nעכשיו: "${short(i.old, 300)}"\nחדש: "${i.value}"`;
    default: return null;
  }
}

// The report line after an office proposal ran, from the tool's own result. Pure.
export function describeOfficeResult(name, input, out) {
  const i = input || {}; const o = out || {};
  switch (name) {
    case 'customer_devices_command': {
      const lines = (o.results || []).map((r) => (r.status === 'acked' ? `✅ ${r.relay} ${r.action === 'on' ? 'הודלק' : 'כובה'}` : `⚠️ ${r.relay} — המכשיר לא אישר (${r.reason || 'לא ידוע'})`));
      return [`אצל ${i._t || `לקוח #${i.user_id}`}:`, ...lines, ...(o.scheduled || []).map((s) => `✅ ${s}`)].join('\n');
    }
    case 'transfer_device': return o.moved === false ? 'המכשיר כבר שייך ללקוח הזה — לא בוצע שינוי.' : `✅ מכשיר #${i.device_id} הועבר${(o.reassigned || []).length ? ` — קודי טלפון חדשים: ${o.reassigned.map((r) => `${r.relay} ${r.from}→${r.to}`).join(', ')}` : ''}`;
    case 'replace_device_hardware': return `✅ מכשיר #${i.device_id} עבר ליחידה ${String(o.to_uid || '').toUpperCase()} (${o.model || 'דגם לא ידוע'}); היחידה הישנה ${String(o.from_uid || '').toUpperCase()} נרשמה במלאי כתקולה. היחידה החדשה תיכנס לפעולה כשתתחבר.`;
    case 'return_device_to_stock': return `✅ מכשיר #${i.device_id} הוחזר למלאי (יחידה ${String(o.mac || '').toUpperCase()})`;
    case 'send_email': return i.to_all === true ? `✅ הדיוור יצא לדרך — ${o.total} נמענים; כל שליחה נרשמת ביומן האימיילים` : `✅ האימייל נשלח אל ${o.to}`;
    case 'send_whatsapp': return o.dev ? `✅ ההודעה נרשמה (סביבת בדיקות — לא נשלחה בפועל) אל ${i.phone}` : `✅ ההודעה נשלחה אל ${i.phone}`;
    case 'call_customer': return `✅ מחייג — הטלפון שלכם יצלצל מיד, וכשתענו תחוברו אל ${i.phone}`;
    case 'open_lead_for_customer': return `✅ ${o.created ? 'נפתח' : 'קיים כבר'} כרטיס מכירות #${o.lead_id}${o.name ? `: ${o.name}` : ''}`;
    case 'create_quote': return `✅ נוצרה הצעת מחיר #${o.quote_id}${o.lead_name ? ` ל${o.lead_name}` : ''}: ${ils(o.amount ?? i.amount)}\n${o.url}\n(הלקוח יוכל לאשר אותה רק אחרי שתישלח — "שלח את הצעה ${o.quote_id}")`;
    case 'send_quote': return `✅ הצעת מחיר #${i.quote_id} ${o.to ? `נשלחה אל ${o.to}` : 'סומנה כנשלחה'}\n${o.url}`;
    case 'approve_quote': return o.already ? `הצעת מחיר #${i.quote_id} כבר אושרה — הזמנה #${o.order_id}` : `✅ הצעת מחיר #${i.quote_id} אושרה ונפתחה הזמנה #${o.order_id}`;
    case 'order_pay_link': return `✅ קישור התשלום להזמנה #${i.order_id}:\n${o.url}`;
    case 'update_setting': return `✅ ההגדרה ${i.key} עודכנה`;
    default: { const d = describeOfficeProposal(name, i); return d ? `✅ ${d}` : null; }
  }
}

// ── the tools' bodies ────────────────────────────────────────────────
// The services answer a missing record in English ("Not found"); the admin reads Hebrew.
export async function runOffice(name, input, ctx) {
  try {
    return await runOfficeTool(name, input, ctx);
  } catch (e) {
    if (e?.status === 404 || /not found$/i.test(String(e?.message || ''))) throw new Error('הרשומה לא נמצאה — לבדוק את המזהה');
    throw e;
  }
}
async function runOfficeTool(name, input, ctx) {
  const { admin, actor, who, source } = ctx;
  const via = { via: source, secretary: true };
  switch (name) {
    // ── reads ──
    case 'list_customers': {
      const cond = ['1=1']; const params = [];
      if (['active', 'suspended'].includes(input.status)) { cond.push('u.status = ?'); params.push(input.status); }
      const q = String(input.q || '').trim();
      if (q) {
        const digits = q.replace(/\D/g, '');
        cond.push(`(u.full_name LIKE ? OR u.email LIKE ?${digits.length >= 4 ? ' OR EXISTS (SELECT 1 FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL AND p.phone LIKE ?)' : ''})`);
        params.push(`%${q}%`, `%${q}%`, ...(digits.length >= 4 ? [`%${digits}%`] : []));
      }
      const [{ n }] = await query(`SELECT COUNT(*) AS n FROM users u WHERE ${cond.join(' AND ')}`, params);
      const rows = await query(
        `SELECT u.id, u.full_name, u.status, u.email, u.created_at,
                (SELECT GROUP_CONCAT(p.phone ORDER BY p.is_primary DESC, p.id SEPARATOR ' ') FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL) AS phones,
                (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.device_type <> 'demo' AND d.is_enabled = TRUE) AS devices
           FROM users u WHERE ${cond.join(' AND ')} ORDER BY u.id DESC LIMIT ?`, [...params, lim(input.limit, 40, 60)]);
      return { total: n, customers: rows };
    }
    case 'customer_schedules': {
      const { listSchedules } = await import('./schedules.js');
      const rows = await listSchedules({ userId: need(input.user_id, 'user_id') });
      return { count: rows.length, schedules: rows.slice(0, 60).map((s) => ({
        id: s.id, plan: s.name || null, plan_id: s.plan_id, channel: s.relay_name, device: s.device_name, repeat: s.repeat_type, holidays: s.holidays || undefined,
        on: s.on_time || (s.on_anchor && s.on_anchor !== 'clock' ? `${s.on_anchor}${s.on_offset_min ? ` ${s.on_offset_min > 0 ? '+' : ''}${s.on_offset_min}m` : ''}` : null), on_day: s.on_day_of_week, on_date: s.on_date || undefined,
        off: s.off_time || (s.off_anchor && s.off_anchor !== 'clock' ? `${s.off_anchor}${s.off_offset_min ? ` ${s.off_offset_min > 0 ? '+' : ''}${s.off_offset_min}m` : ''}` : null), off_day: s.off_day_of_week, off_date: s.off_date || undefined,
        enabled: Boolean(s.is_enabled), created_via: s.created_via,
      })), days_note: 'on_day / off_day: 1 = ראשון … 7 = שבת' };
    }
    case 'list_devices': {
      const { listAllDevices } = await import('./devices.js');
      let rows = (await listAllDevices()).filter((d) => d.device_type !== 'demo');
      if (input.user_id) rows = rows.filter((d) => Number(d.user_id) === Number(input.user_id));
      const only = input.only || 'all';
      if (only === 'disabled') rows = rows.filter((d) => !d.is_enabled);
      // offline / sync_error are about devices in service; "all" is every device, disabled ones marked
      if (only === 'offline') rows = rows.filter((d) => d.is_enabled && !d.is_online);
      if (only === 'sync_error') rows = rows.filter((d) => d.is_enabled && d.sync_status === 'error');
      const MAX = 70;
      return { count: rows.length, ...(rows.length > MAX ? { truncated: true, note: `מוצגים ${MAX} המכשירים האחרונים מתוך ${rows.length} — לצמצם לפי לקוח או סינון` } : {}), devices: rows.slice(-MAX).map((d) => ({ id: d.id, name: d.name, disabled: d.is_enabled ? undefined : true, customer: d.owner_name, user_id: d.user_id, mac: d.device_uid || d.removed_uid, channels: d.relay_count, online: Boolean(d.is_online), waiting_first_contact: Boolean(d.first_contact_pending) || undefined, last_seen_at: d.last_seen_at, fw: d.fw_version, sync: d.sync_status, sync_error: d.sync_error || undefined, returned_to_stock: d.returned_to_stock_at || undefined })) };
    }
    case 'device_details': {
      const id = need(input.device_id, 'device_id');
      const [d] = await query(
        `SELECT d.id, d.name, d.user_id, u.full_name AS customer, d.device_uid AS mac, d.removed_uid, d.device_type, d.fw_version, d.relay_count, d.is_online, d.is_enabled,
                d.first_contact_pending, d.last_seen_at, d.sync_status, d.sync_error, d.mute_alerts, d.returned_to_stock_at, d.created_at
           FROM devices d JOIN users u ON u.id = d.user_id WHERE d.id = ?`, [id]);
      if (!d) throw new Error(`אין מכשיר #${id}`);
      d.channels = await query('SELECT id, relay_no, name, ivr_digit, is_enabled, current_state FROM relays WHERE device_id = ? AND deleted_at IS NULL ORDER BY relay_no', [id]);
      if (d.is_enabled && !d.is_online) {
        try { const { diagnoseDevice } = await import('./device-diagnosis.js'); const dg = await diagnoseDevice(id); d.diagnosis = { verdict: dg.verdict, text: dg.text }; } catch (e) { d.diagnosis = { error: e.message }; }
      }
      return d;
    }
    case 'stock': {
      const rows = await query(
        `SELECT p.id, p.mac, p.model, p.fw_version, p.status, p.prepared_at, p.activated_at, p.returned_at, p.broken_at, p.broken_note, u.full_name AS customer
           FROM prepared_devices p LEFT JOIN users u ON u.id = p.activated_user_id ORDER BY COALESCE(p.activated_at, p.prepared_at) DESC`);
      const by = (s) => rows.filter((r) => r.status === s);
      return { available: by('prepared').length, broken: by('broken').length, activated: by('activated').length,
        available_units: by('prepared').slice(0, 40).map((r) => ({ mac: r.mac, model: r.model, fw: r.fw_version, prepared_at: r.prepared_at, second_hand_from: r.returned_at ? r.customer : undefined })),
        broken_units: by('broken').slice(0, 15).map((r) => ({ id: r.id, mac: r.mac, model: r.model, broken_at: r.broken_at, note: r.broken_note, was_at: r.customer })),
        last_activated: by('activated').slice(0, 10).map((r) => ({ mac: r.mac, model: r.model, activated_at: r.activated_at, customer: r.customer })) };
    }
    case 'activity_history': {
      const { getAdminHistory } = await import('./history.js');
      const r = await getAdminHistory({
        user_id: input.user_id || undefined, type: input.type || undefined, status: input.status || undefined, phone: input.phone || undefined,
        from: new Date(Date.now() - lim(input.hours, 48, 24 * 90) * 3600_000), limit: lim(input.limit, 25, 40),
      });
      return r.items.map((it) => ({ type: it.type, at: it.ts, ...it.data, requested_at: undefined, started_at: undefined }));
    }
    case 'list_orders': {
      const cond = ['o.deleted_at IS NULL', 'l.deleted_at IS NULL']; const params = [];
      if (['open', 'delivered', 'cancelled'].includes(input.status)) { cond.push('o.status = ?'); params.push(input.status); }
      if (input.lead_id) { cond.push('o.lead_id = ?'); params.push(need(input.lead_id, 'lead_id')); }
      if (input.q) { cond.push('(l.name LIKE ? OR o.description LIKE ?)'); params.push(`%${input.q}%`, `%${input.q}%`); }
      return query(
        `SELECT o.id, o.lead_id, l.name AS lead_name, o.description, o.amount, o.status, o.notes, o.created_at,
                (SELECT COALESCE(SUM(p.amount), 0) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL) AS paid
           FROM crm_orders o JOIN crm_leads l ON l.id = o.lead_id WHERE ${cond.join(' AND ')} ORDER BY o.id DESC LIMIT ?`, [...params, lim(input.limit, 25, 40)]);
    }
    case 'list_quotes': {
      const cond = ['q.deleted_at IS NULL']; const params = [];
      if (input.lead_id) { cond.push('q.lead_id = ?'); params.push(need(input.lead_id, 'lead_id')); }
      if (['open', 'approved', 'cancelled'].includes(input.status)) { cond.push('q.status = ?'); params.push(input.status); }
      const rows = await query(
        `SELECT q.id, q.lead_id, l.name AS lead_name, q.description, q.amount, DATE_FORMAT(q.valid_until, '%Y-%m-%d') AS valid_until, q.status, q.sent_at, q.approved_at, q.order_id, q.token
           FROM crm_quotes q JOIN crm_leads l ON l.id = q.lead_id WHERE ${cond.join(' AND ')} ORDER BY q.id DESC LIMIT 30`, params);
      return rows.map(({ token, ...q }) => ({ ...q, url: `${baseUrl()}/quote/${token}` }));
    }
    case 'whatsapp_log': {
      const cond = ['m.created_at >= UTC_TIMESTAMP() - INTERVAL ? HOUR']; const params = [lim(input.hours, 72, 24 * 60)];
      const phone = normalizePhone(String(input.phone || ''));
      if (phone) { cond.push('m.phone = ?'); params.push(phone); } else { cond.push('m.phone <> ?'); params.push(ctx.phone || ''); } // not the admin's own chat with the secretary
      // …and never another superadmin's: that chat carries their mail and their notes.
      const others = await otherAdminPhones(ctx);
      if (phone && others.includes(phone)) throw new Error('זו שיחה של מנהל אחר עם המזכירה שלו — היא לא חלק מהיומן');
      if (others.length) { cond.push(`m.phone NOT IN (${others.map(() => '?').join(',')})`); params.push(...others); }
      if (input.q) { cond.push('m.body LIKE ?'); params.push(`%${input.q}%`); }
      const rows = await query(
        `SELECT m.id, m.phone, u.full_name AS customer, m.direction, m.kind, LEFT(m.body, 300) AS body, m.status, m.created_at
           FROM whatsapp_messages m LEFT JOIN users u ON u.id = m.user_id WHERE ${cond.join(' AND ')} ORDER BY m.id DESC LIMIT ?`, [...params, lim(input.limit, 25, 40)]);
      return rows.reverse();
    }
    case 'email_log': {
      const cond = ['1=1']; const params = [];
      if (input.q) { cond.push('(l.to_email LIKE ? OR l.subject LIKE ? OR u.full_name LIKE ?)'); params.push(`%${input.q}%`, `%${input.q}%`, `%${input.q}%`); }
      if (input.only_failed === true) cond.push("(l.status = 'failed' OR l.last_event IN ('bounced','complained'))");
      return query(
        `SELECT l.id, l.kind, l.to_email, u.full_name AS customer, l.subject, l.status, l.last_event, l.error, l.created_at
           FROM email_log l LEFT JOIN users u ON u.id = l.user_id WHERE ${cond.join(' AND ')} ORDER BY l.id DESC LIMIT ?`, [...params, lim(input.limit, 20, 30)]);
    }
    case 'action_log': {
      const cond = ['a.created_at >= UTC_TIMESTAMP() - INTERVAL ? HOUR']; const params = [lim(input.hours, 48, 24 * 90)];
      if (input.entity) { cond.push('a.entity = ?'); params.push(String(input.entity)); }
      if (input.entity_id) { cond.push('a.entity_id = ?'); params.push(need(input.entity_id, 'entity_id')); }
      if (input.action) { cond.push('a.action LIKE ?'); params.push(`%${input.action}%`); }
      return query(
        `SELECT a.id, a.actor_type, COALESCE(ad.name, u.full_name) AS actor, a.action, a.entity, a.entity_id, LEFT(CAST(a.diff AS CHAR), 250) AS diff, a.created_at
           FROM audit_log a LEFT JOIN admins ad ON a.actor_type = 'admin' AND ad.id = a.actor_id
           LEFT JOIN users u ON a.actor_type IN ('user','ivr','whatsapp') AND u.id = a.actor_id
          WHERE ${cond.join(' AND ')} ORDER BY a.id DESC LIMIT ?`, [...params, lim(input.limit, 25, 40)]);
    }
    case 'get_settings': {
      const q = String(input.q || '').trim().toLowerCase();
      const rows = (await listSettings()).filter((s) => !protectedSetting(s.setting_key)).filter((s) => !q || String(s.setting_key).toLowerCase().includes(q) || String(s.description || '').toLowerCase().includes(q));
      return { count: rows.length, settings: rows.slice(0, 40).map((s) => ({ key: s.setting_key, value: short(s.setting_value, 400), description: s.description || undefined, panel_only: lockedSetting(s.setting_key) || undefined })) };
    }
    case 'list_admins':
      return query('SELECT id, name, email, phone, role, is_active, last_login_at FROM admins ORDER BY id');
    case 'contact_card': {
      const { contactCard } = await import('./contactCard.js');
      const phone = normalizePhone(String(input.phone || '')) || null;
      if (!input.user_id && !input.lead_id && !phone) throw new Error('צריך חשבון לקוח, ליד או מספר טלפון');
      const card = await contactCard({ userId: input.user_id || null, leadId: input.lead_id || null, phone });
      if (!card) throw new Error('לא נמצא כרטיס כזה');
      const others = new Set(await otherAdminPhones(ctx));
      if (phone && others.has(phone)) throw new Error('זה המספר של מנהל אחר — הכרטיס שלו אינו זמין מכאן');
      if (Array.isArray(card.timeline)) card.timeline = card.timeline.filter((t) => !(t.kind === 'whatsapp' && others.has(t.phone)));
      if (Array.isArray(card.timeline)) {
        card.timeline = [...card.timeline].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 25).map((t) => ({ ...t, detail: t.detail ? short(t.detail, 160) : t.detail, body: t.body ? short(t.body, 160) : t.body }));
      }
      return card;
    }

    // ── writes ──
    case 'update_customer': {
      const id = need(input.user_id, 'user_id');
      const { getUser, setUserEmailAdmin } = await import('./users.js');
      const before = await getUser(id);
      if (!before) throw new Error(`אין חשבון לקוח #${id}`);
      const f = {};
      if (input.full_name !== undefined) { f.full_name = String(input.full_name).trim().slice(0, 100); if (f.full_name.length < 2) throw new Error('שם הלקוח חסר'); }
      if (input.notes !== undefined) f.notes = input.notes ? String(input.notes).slice(0, 2000) : null;
      if (input.status !== undefined) { if (!['active', 'suspended'].includes(input.status)) throw new Error('סטטוס לא תקין'); f.status = input.status; }
      if (input.require_pin !== undefined) f.require_pin = Boolean(input.require_pin);
      // Phones are checked before anything is written: a bad number changes nothing.
      const add = input.add_phone ? normalizePhone(String(input.add_phone)) : null;
      if (input.add_phone && !isValidIsraeliPhone(add)) throw new Error('המספר להוספה אינו תקין');
      let existing = null;
      if (add) {
        [existing] = await query('SELECT id, user_id, deleted_at FROM user_phones WHERE phone = ?', [add]);
        if (existing && Number(existing.user_id) !== id) throw new Error(`המספר ${add} כבר משויך לחשבון לקוח #${existing.user_id}`);
        if (existing && existing.deleted_at == null) throw new Error(`המספר ${add} כבר קיים בחשבון הזה`);
      }
      let removeRow = null;
      if (input.remove_phone) {
        [removeRow] = await query('SELECT id, phone FROM user_phones WHERE user_id = ? AND phone = ? AND deleted_at IS NULL', [id, normalizePhone(String(input.remove_phone)) || '']);
        if (!removeRow) throw new Error(`המספר ${input.remove_phone} אינו בחשבון הזה`);
      }
      if (!Object.keys(f).length && input.email === undefined && !add && !removeRow) throw new Error('אין מה לעדכן');
      // The login address goes first: it is the one step another account can refuse
      // (an address that is someone else's), and a refusal must leave nothing half done.
      if (input.email !== undefined) await setUserEmailAdmin({ userId: id, email: input.email, actor });
      if (Object.keys(f).length) await query(`UPDATE users SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')}, updated_by = ? WHERE id = ?`, [...Object.values(f), actor, id]);
      if (input.email !== undefined) f.email = input.email;
      if (add) {
        if (existing) await query('UPDATE user_phones SET deleted_at = NULL, verified_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [actor, existing.id]);
        else await query('INSERT INTO user_phones (user_id, phone, verified_at, created_by) VALUES (?,?,UTC_TIMESTAMP(),?)', [id, add, actor]);
      }
      if (removeRow) await query('UPDATE user_phones SET deleted_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [actor, removeRow.id]);
      // A suspension or a changed login address ends the customer's open sessions, as in the panel.
      if (input.email !== undefined || f.status === 'suspended') {
        const { invalidateSession } = await import('../api/middleware.js');
        invalidateSession('user', id);
      }
      await logAction(who, 'update', 'user', id, { before: { full_name: before.full_name, status: before.status, email: before.email, notes: before.notes }, after: { ...f, add_phone: add || undefined, remove_phone: removeRow?.phone, ...via } });
      return { ok: true, user_id: id };
    }
    case 'customer_devices_command': {
      const userId = need(input.user_id, 'user_id');
      if (!Array.isArray(input.actions) || !input.actions.length) throw new Error('אין פעולות לביצוע');
      const { runNluActions } = await import('./nluExec.js');
      const { results } = await runNluActions({ userId, actions: input.actions, tz: input.tz, source, actor: who });
      await logAction(who, 'customer_command', 'user', userId, { after: { text: input.text, actions: input.actions.map((a) => a.summary), ...via } });
      return { ok: true, results: results.map((r) => ({ relay: r.relay_name, action: r.action, status: r.status, reason: r.fail_reason || null })), scheduled: input.actions.filter((a) => a.kind !== 'immediate').map((a) => a.summary) };
    }
    case 'update_device': {
      const id = need(input.device_id, 'device_id');
      const patch = {};
      for (const k of ['name', 'is_enabled', 'mute_alerts']) if (input[k] !== undefined) patch[k] = input[k];
      if (!Object.keys(patch).length) throw new Error('אין מה לעדכן');
      const { patchDevice } = await import('./devices.js');
      const recovery = await patchDevice(id, patch, { actor });
      await logAction(who, 'update', 'device', id, { after: { ...patch, ...via } });
      return { ok: true, device_id: id, recovery };
    }
    case 'return_device_to_stock': {
      const id = need(input.device_id, 'device_id');
      const { returnDeviceToStock } = await import('./devices.js');
      const r = await returnDeviceToStock(id, { actor });
      await logAction(who, 'return_to_stock', 'device', id, { after: { ...r, ...via } });
      return { ok: true, ...r };
    }
    case 'transfer_device': {
      const id = need(input.device_id, 'device_id'); const to = need(input.user_id, 'user_id');
      const { transferDevice, transferPreview } = await import('./devices.js');
      // Codes that clash at the target move to its next free ones, as the panel's dialog proposes.
      const preview = await transferPreview(id, to);
      const codes = Object.fromEntries(preview.channels.filter((c) => c.conflict).map((c) => [c.relay_id, c.proposed]));
      const r = await transferDevice(id, to, { actor, codes: Object.keys(codes).length ? codes : null });
      if (r.moved !== false) await logAction(who, 'transfer', 'device', id, { after: { user_id: to, reassigned: r.reassigned?.length ? r.reassigned : undefined, ...via } });
      return { ok: true, ...r };
    }
    case 'replace_device_hardware': {
      const id = need(input.device_id, 'device_id');
      const { replaceHardware } = await import('./devices.js');
      const r = await replaceHardware(id, { mac: input.mac, note: input.note || null, actor });
      await logAction(who, 'replace_hardware', 'device', id, { after: { from_uid: r.from_uid, to_uid: r.to_uid, model: r.model, ...via } });
      return { ok: true, ...r };
    }
    case 'update_channel': {
      const id = need(input.relay_id, 'relay_id');
      const patch = {};
      for (const k of ['name', 'ivr_digit', 'is_enabled']) if (input[k] !== undefined) patch[k] = input[k];
      if (!Object.keys(patch).length) throw new Error('אין מה לעדכן');
      const { patchRelay } = await import('./relays.js');
      try {
        await patchRelay({ userId: null, relayId: id, patch, force: input.force === true, actor });
      } catch (e) {
        if (e?.code === 'HAS_SCHEDULES') throw new Error('לערוץ יש תזמונים פעילים — כדי להשבית אותו יחד איתם יש לבקש זאת במפורש');
        if (e?.code === 'IVR_DIGIT_TAKEN') throw new Error('קוד הטלפון הזה כבר תפוס אצל הלקוח');
        throw e;
      }
      await logAction(who, 'update', 'relay', id, { after: { ...patch, force: input.force === true || undefined, ...via } });
      return { ok: true, relay_id: id };
    }
    case 'update_schedule': {
      const id = need(input.schedule_id, 'schedule_id');
      const { updateSchedule, deleteSchedule } = await import('./schedules.js');
      if (input.deleted === true) {
        await deleteSchedule({ userId: null, scheduleId: id, actor });
        await logAction(who, 'delete', 'schedule', id, { ...via });
        return { ok: true, schedule_id: id, deleted: true };
      }
      if (input.is_enabled === undefined) throw new Error('אין מה לעדכן');
      await updateSchedule({ userId: null, scheduleId: id, patch: { is_enabled: Boolean(input.is_enabled) }, actor });
      await logAction(who, 'update', 'schedule', id, { after: { is_enabled: Boolean(input.is_enabled), ...via } });
      return { ok: true, schedule_id: id };
    }
    case 'update_ticket': {
      const id = need(input.ticket_id, 'ticket_id');
      if (!['new', 'read', 'closed'].includes(input.status)) throw new Error('סטטוס לא תקין');
      const r = await query('UPDATE support_messages SET status = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND deleted_at IS NULL', [input.status, actor, id]);
      if (!r.affectedRows) throw new Error(`אין פנייה #${id}`);
      await logAction(who, `support_${input.status}`, 'support_message', id, { ...via });
      return { ok: true, ticket_id: id };
    }
    case 'send_email': {
      const subject = String(input.subject || '').trim().slice(0, 200);
      const text = String(input.body || '').trim();
      if (!subject || !text) throw new Error('נושא ותוכן נדרשים');
      const { sendEmail, sendBroadcast, broadcastRecipientCount, buildEmailHtml } = await import('./email.js');
      const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
      const html = buildEmailHtml(textToHtml(text), { assetBase: String(await getSetting('email.asset_base', '')).trim() || baseUrl() });
      if (input.to_all === true) {
        const total = await broadcastRecipientCount();
        await logAction(who, 'email_broadcast', 'email', null, { subject, count: total, ...via });
        sendBroadcast({ subject, text, html, from, adminId: admin.id }).catch((e) => console.error('[secretary] broadcast:', e.message));
        return { ok: true, started: true, total };
      }
      const [u] = await query('SELECT id, email FROM users WHERE id = ?', [need(input.user_id, 'user_id')]);
      if (!u?.email) throw new Error('ללקוח הזה אין כתובת אימייל');
      await sendEmail({ to: u.email, subject, text, html, kind: 'broadcast', userId: u.id, adminId: admin.id, from });
      await logAction(who, 'email_user', 'email', u.id, { subject, email: u.email, ...via });
      return { ok: true, to: u.email };
    }
    case 'send_whatsapp': {
      const phone = normalizePhone(String(input.phone || ''));
      const text = String(input.text || '').trim();
      if (!phone || !text) throw new Error('מספר ונוסח נדרשים');
      if (text.length > 3000) throw new Error('ההודעה ארוכה מדי לוואטסאפ');
      await assertWhatsappWindow(phone);
      const { sendText } = await import('../whatsapp/client.js');
      const r = await sendText({ phone, userId: input.user_id > 0 ? Number(input.user_id) : null, text, kind: 'admin_message' });
      if (!r?.ok) throw new Error(`וואטסאפ לא קיבל את ההודעה (${r?.error || 'לא ידוע'}) — אפשר לכתוב ללקוח רק אם הוא כתב לנו ב-24 השעות האחרונות`);
      await logAction(who, 'whatsapp_send', 'whatsapp', null, { after: { phone, text: short(text, 300), ...via } });
      return { ok: true, phone, dev: Boolean(r.dev) };
    }
    case 'call_customer': {
      const { bridgeCall } = await import('./outboundCall.js');
      // The admin is on a phone: the leg that rings is their own mobile, never the desk softphone.
      const r = await bridgeCall({ customerPhone: input.phone, agentPhone: ctx.phone, via: 'phone', leadId: input.lead_id > 0 ? Number(input.lead_id) : null, userId: input.user_id > 0 ? Number(input.user_id) : null, actor });
      await logAction(who, 'contact_callback', 'callback', r.id, { phone: r.phone, agent_phone: r.agentPhone, status: r.status, ...via });
      if (r.status !== 'ok') throw new Error(`החיוג לא יצא (${short(r.detail || 'לא ידוע', 120)})`);
      const { archiveCallRecordingInBackground } = await import('./callRecording.js');
      archiveCallRecordingInBackground({ id: r.id, phone: r.phone, at: new Date() });
      return { ok: true, callback_id: r.id, phone: r.phone };
    }
    case 'open_lead_for_customer': {
      const { leadForUser } = await import('./crm.js');
      const lead = await leadForUser(need(input.user_id, 'user_id'), actor);
      if (lead.created) await logAction(who, 'crm_lead_create', 'crm_lead', lead.id, { after: { name: lead.name, user_id: lead.user_id, ...via } });
      return { ok: true, lead_id: lead.id, created: lead.created, name: lead.name };
    }
    case 'create_quote': {
      const { createQuote, quoteWithLead } = await import('./quotes.js');
      const r = await createQuote({ leadId: need(input.lead_id, 'lead_id'), description: input.description, amount: input.amount, notes: input.notes || null, validUntil: input.valid_until || null, actor });
      await logAction(who, 'crm_quote_create', 'crm_quote', r.id, { after: { lead_id: r.lead_id, description: r.description, amount: r.amount, valid_until: r.valid_until, ...via } });
      const q = await quoteWithLead('q.id = ?', r.id);
      return { ok: true, quote_id: r.id, lead_name: r.lead_name, amount: r.amount, url: `${baseUrl()}/quote/${q.token}` };
    }
    case 'update_quote': {
      const id = need(input.quote_id, 'quote_id');
      const { quoteWithLead, cleanValidUntil, quoteLock } = await import('./quotes.js');
      const { withNamedLock } = await import('../db/pool.js');
      const f = {};
      if (input.description !== undefined) { f.description = String(input.description).trim().slice(0, 255); if (f.description.length < 2) throw new Error('חסר תיאור'); }
      if (input.amount !== undefined) { const a = Number(input.amount); if (!Number.isFinite(a) || a <= 0) throw new Error('סכום לא תקין'); f.amount = Math.round(a * 100) / 100; }
      if (input.notes !== undefined) f.notes = input.notes ? String(input.notes).slice(0, 255) : null;
      if (input.valid_until !== undefined) f.valid_until = cleanValidUntil(input.valid_until);
      if (input.status !== undefined) { if (!['open', 'cancelled'].includes(input.status)) throw new Error('סטטוס לא תקין'); f.status = input.status; }
      if (!Object.keys(f).length) throw new Error('אין מה לעדכן');
      const changed = { ...f };
      f.updated_at = new Date(); f.updated_by = actor;
      const r = await withNamedLock(quoteLock(id), 10, async () => {
        const q = await quoteWithLead('q.id = ?', id);
        if (!q) throw new Error(`אין הצעת מחיר #${id}`);
        if (q.status === 'approved') throw new Error('הצעת המחיר כבר אושרה והפכה להזמנה — מעדכנים את ההזמנה');
        return query(`UPDATE crm_quotes SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND status <> 'approved'`, [...Object.values(f), id]);
      });
      if (!r.locked || !r.value.affectedRows) throw new Error('הצעת המחיר מטופלת כרגע או אושרה בינתיים — נסו שוב');
      await logAction(who, 'crm_quote_update', 'crm_quote', id, { after: { ...changed, ...via } });
      return { ok: true, quote_id: id };
    }
    case 'send_quote': {
      const id = need(input.quote_id, 'quote_id');
      const { quoteWithLead } = await import('./quotes.js');
      const q = await quoteWithLead('q.id = ?', id);
      if (!q) throw new Error(`אין הצעת מחיר #${id}`);
      if (q.state !== 'open') throw new Error(q.state === 'expired' ? 'תוקף הצעת המחיר פג — לעדכן את תאריך התוקף לפני השליחה' : 'אפשר לשלוח רק הצעת מחיר פתוחה');
      const url = `${baseUrl()}/quote/${q.token}`;
      const amount = Number(q.amount).toLocaleString('he-IL');
      const until = q.valid_until ? q.valid_until.split('-').reverse().join('.') : null;
      const name = q.lead_name || 'לקוח';
      let to = null;
      if (input.via === 'email') {
        to = String(input.email || q.lead_email || '').trim();
        if (!EMAIL.test(to)) throw new Error('אין כתובת אימייל תקינה בכרטיס — לציין כתובת');
        const { sendEmail, buildEmailHtml } = await import('./email.js');
        const bodyHtml = `<p>שלום ${esc(name)},</p><p>מצורפת הצעת מחיר מספר <b>${q.id}</b> על סך <b>₪${amount}</b> כולל מע״מ${until ? `, בתוקף עד ${until}` : ''}.</p>`
          + `<p><a href="${esc(url)}" style="display:inline-block;background:#2E4D56;color:#ffffff;text-decoration:none;border-radius:999px;padding:10px 22px;font-weight:bold">לצפייה בהצעה ולאישורה</a></p>`
          + '<p>לכל שאלה אנחנו כאן: 04-3131481.</p><p>תודה שפניתם לזימנא.</p>';
        await sendEmail({
          to, subject: `הצעת מחיר ${q.id} — זימנא`,
          text: `שלום ${name},\nהצעת מחיר מספר ${q.id} על סך ₪${amount} כולל מע״מ${until ? `, בתוקף עד ${until}` : ''}.\nלצפייה בהצעה ולאישורה:\n${url}\n\nזימנא · 04-3131481`,
          html: buildEmailHtml(bodyHtml, { assetBase: String(await getSetting('email.asset_base', '')).trim() || baseUrl() }),
          kind: 'other', userId: q.lead_user_id || null, adminId: admin.id, ref: `quote:${q.id}`, from: String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim(),
        });
      } else if (input.via === 'whatsapp') {
        to = normalizePhone(String(q.lead_phone || '').split(/[,\s]+/)[0]);
        if (!to) throw new Error('אין מספר טלפון בכרטיס המכירות');
        await assertWhatsappWindow(to);
        const { sendText } = await import('../whatsapp/client.js');
        const r = await sendText({ phone: to, userId: q.lead_user_id || null, kind: 'admin_message', text: `שלום ${name}, הצעת מחיר מספר ${q.id} מזימנא על סך ₪${amount} כולל מע״מ${until ? `, בתוקף עד ${until}` : ''}.\nלצפייה ולאישור:\n${url}` });
        if (!r?.ok) throw new Error(`וואטסאפ לא קיבל את ההודעה (${r?.error || 'לא ידוע'}) — אפשר לכתוב ללקוח רק אם הוא כתב לנו ב-24 השעות האחרונות. הקישור להעברה ידנית: ${url}`);
      } else if (input.via !== 'link') throw new Error('ערוץ שליחה לא מוכר');
      await query('UPDATE crm_quotes SET sent_at = COALESCE(sent_at, UTC_TIMESTAMP()) WHERE id = ?', [id]);
      await logAction(who, 'crm_quote_send', 'crm_quote', id, { after: { via: input.via, to: to || undefined, secretary: true } });
      return { ok: true, quote_id: id, to, url };
    }
    case 'approve_quote': {
      const id = need(input.quote_id, 'quote_id');
      const { approveQuote } = await import('./quotes.js');
      const r = await approveQuote({ id, by: actor, actor, seenVersion: input.version });
      if (!r.already) await logAction(who, 'crm_quote_approve', 'crm_quote', id, { after: { order_id: r.order_id, amount: r.quote.amount, ...(r.recovered ? { recovered: true } : {}), ...via } });
      return { ok: true, quote_id: id, order_id: r.order_id, already: Boolean(r.already) };
    }
    case 'order_pay_link': {
      const id = need(input.order_id, 'order_id');
      const { cardPayStatus, ensurePayToken } = await import('./cardcom.js');
      if (!(await cardPayStatus()).card) throw new Error('תשלום בכרטיס אשראי מושבת כרגע בשרת הזה — אין קישור תשלום');
      const token = await ensurePayToken(id);
      await logAction(who, 'crm_order_pay_link', 'crm_order', id, { ...via });
      return { ok: true, order_id: id, url: `${baseUrl()}/pay/${token}` };
    }
    case 'update_setting': {
      const key = String(input.key || '').trim();
      if (lockedSetting(key)) throw new Error(`ההגדרה ${key} משתנה רק בפאנל הניהול`);
      const [row] = await query('SELECT setting_value FROM settings WHERE setting_key = ?', [key]);
      if (!row) throw new Error(`אין הגדרה בשם ${key}`);
      // What the admin approved was "from this value to that one": a value changed since is not overwritten blind.
      if (input.old !== undefined && String(row.setting_value ?? '') !== String(input.old)) throw new Error('ההגדרה שונתה מאז שהוקראה — בקשו שוב כדי לראות את הערך העדכני');
      await putSettings([{ setting_key: key, setting_value: String(input.value ?? '') }]);
      await logAction(who, 'update', 'settings', null, { before: { [key]: row.setting_value }, after: [{ setting_key: key, setting_value: String(input.value ?? '') }], ...via });
      return { ok: true, key };
    }
    default:
      throw new Error(`כלי לא מוכר: ${name}`);
  }
}

export const OFFICE_RULES = `
הרשאות מלאות (מנהל-על) — מעבר למכירות ולספר, יש לך את שאר מפתחות המשרד:
12. חשבונות לקוח: list_customers, customer_details, contact_card (כל ההיסטוריה של אדם אחד), update_customer (שם, הערות, אימייל, השעיה/החזרה, הוספה/הסרה של מספר).
13. מכשירים של כל לקוח: list_devices / device_details / stock לבירור; update_device (שם, השבתה, שחזור), return_device_to_stock, transfer_device, replace_device_hardware, update_channel (שם / קוד טלפון / השבתה). "למה המכשיר של כהן מנותק?" → find_contacts → customer_details → device_details (מחזיר אבחון).
14. הדלקה, כיבוי ותזמונים אצל לקוח: customer_devices_command עם מזהה הלקוח והפקודה במילים של המנהל — המערכת מפרשת מול הערוצים של אותו לקוח ומקריאה למנהל בדיוק מה יבוצע. אם הכלי מחזיר שגיאה (לא הובן, אין ערוץ כזה) — להעביר את ההסבר למנהל ולשאול. לצפייה בתזמונים: customer_schedules; להשבתה/מחיקה של תזמון מסוים: update_schedule. למכשירים של המנהל עצמו — my_devices_command.
15. הצעות מחיר: create_quote (לליד; לחשבון לקוח בלי ליד — קודם open_lead_for_customer), send_quote (email / whatsapp / link), update_quote, approve_quote כשהלקוח הסכים. הזמנה לחשבון לקוח קיים: open_lead_for_customer ואז create_order עם המזהה שהוחזר.
16. פנייה ללקוח: send_email (ללקוח אחד, או to_all רק כשהמנהל אמר במפורש "לכל הלקוחות"), send_whatsapp, call_customer. את הנוסח כותבים כפי שהמנהל הכתיב — מותר לתקן שגיאות תמלול ופיסוק, אסור להוסיף תוכן. בלי נוסח — לשאול מה לכתוב.
17. מערכת: system_status, activity_history (פקודות ושיחות), whatsapp_log, email_log, action_log (מי שינה מה), list_admins, get_settings / update_setting. הגדרה משנים רק לפי מפתח מדויק שנמצא ב-get_settings, ורק לפי ערך שהמנהל אמר; ערך של רשימה (מספרים מופרדים בפסיק) — להעביר את הרשימה המלאה החדשה, לא רק את התוספת.
18. מה שאין מכאן, ועושים בפאנל הניהול: מנהלים והרשאות, קודי PIN, כניסה לחשבון של לקוח, הקלטות וקולות של הקו, חשבוניות ותשלומי אשראי, מסד הנתונים. אם המנהל מבקש אחד מאלה — לומר שזה נעשה בפאנל.`;

export const OFFICE_HELP = `
הרשאות מלאות — גם:
• מה המצב אצל כהן? · למה המכשיר של לוי מנותק? · מה במלאי?
• כבה את הדוד אצל משה כהן · הדלק ללוי את הסלון כל שישי ב-16:00
• תשעה את החשבון של… · תוסיף ללוי את המספר 0521234567
• תעביר את מכשיר 12 ליוסי לוי · החלף חומרה למכשיר 12 ביחידה 80F3DAC7DEEC
• הצעת מחיר לכהן 4 ערוצים 2400 · שלח את הצעה 15760 במייל
• שלח מייל ללוי: … · וואטסאפ לכהן: … · תתקשר לכהן
• מה ההגדרה של…? · תשנה את… · מי שינה את…? · פקודות שנכשלו היום`;
