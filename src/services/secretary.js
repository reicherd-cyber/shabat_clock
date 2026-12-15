// The office secretary (2026-11-02): a superadmin's own WhatsApp number talks
// to a Claude agent that holds the office keys — leads, orders, payments, the
// ledger, the task board, the support inbox, customer accounts and devices —
// and acts the way a human secretary would: a clear instruction is read back
// and carried out once the admin confirms; an unclear one gets one short
// question. The confirm binds execution to the proposal, with no model in
// between: a write the model asks for is never run in that turn — it is
// recorded as a proposal {tool, arguments}, read back in words generated here
// from those very arguments, stored on the WhatsApp session once the read-back
// reached the admin, and run by executeProposals() on the admin's yes exactly
// as recorded. Memory is the chat itself: the last hours of whatsapp_messages
// are replayed to the model, so "6000" after "what is the amount?" completes
// the order, and "cancel that" finds the id in the secretary's own last line.
//
// Every write goes through the same service functions and SQL the admin panel
// uses, stamped actor 'admin:<id>' and audited as that admin. The model never
// touches SQL: it only picks a tool and its arguments. The phone (IVR key 8)
// still runs the structured assistant in adminAssistant.js.
import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logAction } from './audit.js';
import crypto from 'node:crypto';
import { normalizePhone, isValidIsraeliPhone } from './phone.js';
import { isValidIvrDigit } from './ivrCode.js';
import { localParts } from './time.js';
import { costUsd, totalInputTokens, quickAnswerParams } from './aiPricing.js';
import { aiAllowed } from './aiBudget.js';
import { createLead, findLeads, createOrder, addPayment, listOpenOrders, PAYMENT_METHODS, CRM_STATUSES, devicesCsv, staleItemsAfterEdit } from './crm.js';
import { createFinanceEntry, updateFinanceEntry, softDeleteFinanceEntry, getFinance } from './finance.js';
import { insertReply, cleanReplyBody, notifyUserOfReply } from './supportThread.js';
import { interpretCommand } from './nlu.js';
import { runNluActions } from './nluExec.js';
import { adminByPhone, assertAdminLive, todayStr } from './adminAssistant.js';
import { isLockedDown } from '../monitor/guardian.js';
import { PERSONAL_TOOLS, PERSONAL_READS, PERSONAL_DRY_IDS, PERSONAL_RULES, PERSONAL_HELP, isPersonalTool, preparePersonal, runPersonal, describePersonalProposal, describePersonalResult, personalContext, webSearchTool } from './secretaryPersonal.js';
import { tryShortcut, learnFromTurn, rejectLastShortcut } from './secretaryShortcuts.js';
import { OFFICE_TOOLS, OFFICE_READS, OFFICE_DRY_IDS, OFFICE_RULES, OFFICE_HELP, isOfficeTool, prepareOffice, runOffice, describeOfficeProposal, describeOfficeResult } from './secretaryOffice.js';

const LOCKED_MSG = '🔒 ממשק הניהול נעול על ידי שומר המערכת. ראו את המייל ששלח למנהלי-העל, או שחררו מהשרת (node scripts/guardian.mjs unlock).';

export const SECRETARY_DAILY_MAX = 300; // model calls per admin per day

// The admin's "yes" to the secretary's read-back: the confirm button, or a
// bare word of assent (with trailing punctuation / a thumbs-up). Pure.
const YES = /^(כן|אישור|מאשר|מאשרת|אשר|בצע|בצעי|תבצע|תבצעי|אוקיי|אוקי|או קיי|בסדר|סבבה|יאללה|מעולה|נכון|ok|okay|yes|y|go)[\s!.,✅👍🙏]*$/i;
export const isConfirmation = (text, buttonId = null) => buttonId === 'confirm_yes' || YES.test(String(text || '').trim());

// ── proposals ────────────────────────────────────────────────────────
// A proposal is {name, input}: the tool call the model asked for, verbatim.
// A create_* the model needs the id of (an order for a lead that does not
// exist yet) gets a negative placeholder — PLACEHOLDER(i) for the i-th
// proposal — which executeProposals() replaces with the real id. Pure.
export const PLACEHOLDER = (idx) => -(idx + 1);
export function substituteIds(input, created) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    out[k] = (k.endsWith('_id') && Number.isInteger(v) && v < 0 && created[-v - 1] != null) ? created[-v - 1] : v;
  }
  return out;
}

const ils = (n) => `₪${Number(n).toLocaleString('he-IL', { maximumFractionDigits: 2 })}`;
const METHOD_HE = { cash: 'מזומן', transfer: 'העברה', bit: 'ביט', credit: 'אשראי', check: "צ'ק", other: 'אחר' };
const REC_HE = { monthly: 'כל חודש', yearly: 'כל שנה' };
const STATUS_HE = { new: 'חדש', interested: 'מתעניין', not_interested: 'לא מעוניין', customer: 'לקוח', open: 'פתוחה', delivered: 'סופקה', cancelled: 'בוטלה', in_progress: 'בטיפול', done: 'בוצעה', low: 'נמוכה', normal: 'רגילה', high: 'גבוהה' };
const FIELD_HE = { name: 'שם', phone: 'טלפון', email: 'אימייל', city: 'עיר', status: 'סטטוס', follow_up: 'מעקב', notes: 'הערות', notes_append: 'הערה', description: 'תיאור', amount: 'סכום', title: 'כותרת', category: 'קטגוריה', entry_date: 'תאריך', recurrence: 'תדירות', note: 'הערה', due_date: 'תאריך יעד', priority: 'עדיפות' };
const changes = (input, skip) => Object.entries(input).filter(([k, v]) => !skip.includes(k) && v !== undefined)
  .map(([k, v]) => `${FIELD_HE[k] || k}: ${v === '' || v === null ? '—' : k === 'amount' ? ils(v) : (STATUS_HE[v] || v)}`).join(', ');

// A Shelly's MAC as the system keys it: 12 hex characters, lower case ('' when it is not one). Pure.
export const cleanMac = (v) => { const m = String(v ?? '').toLowerCase().replace(/[^0-9a-f]/g, ''); return m.length === 12 ? m : ''; };
// "80f3dac7deec" → "80:F3:DA:C7:DE:EC" — the way it is printed on the unit, for the read-back.
export const prettyMac = (v) => (cleanMac(v) ? cleanMac(v).toUpperCase().match(/../g).join(':') : String(v ?? ''));
// The n smallest valid IVR codes this customer does not use yet. Pure.
export function freeIvrDigits(taken, n) {
  const used = new Set((taken || []).map(Number)); const out = [];
  for (let d = 1; out.length < n && isValidIvrDigit(d); d++) if (!used.has(d)) out.push(d);
  return out;
}

// The read-back line of one proposal, from its arguments alone — what the
// admin approves is what runs. `lookup` carries names for ids that exist
// ({leads: {id: name}, orders: {id: description}}); a placeholder id reads
// from the proposal it points at. Pure.
export function describeProposal(name, input, lookup = {}, proposals = []) {
  const i = input || {};
  const leadName = (id) => (id < 0 ? (proposals[-id - 1]?.input?.name || proposals[-id - 1]?.input?._t) : lookup.leads?.[id]) || `#${id}`;
  const orderName = (id) => (id < 0 ? proposals[-id - 1]?.input?.description : lookup.orders?.[id]) || `#${id}`;
  const userName = (id) => (id < 0 ? proposals[-id - 1]?.input?.full_name : lookup.users?.[id]) || `#${id}`;
  switch (name) {
    case 'create_lead': return `ליד חדש: ${i.name}${i.phone ? `, ${i.phone}` : ''}${i.city ? `, ${i.city}` : ''}${i.notes ? ` (${i.notes})` : ''}`;
    case 'update_lead': return i.deleted === true ? `העברת ליד ${leadName(i.lead_id)} לארכיון` : `עדכון ליד ${leadName(i.lead_id)}: ${changes(i, ['lead_id', 'deleted'])}`;
    case 'create_order': return `הזמנה ל${leadName(i.lead_id)}: ${i.description}, ${ils(i.amount)}`;
    case 'update_order': return i.deleted === true ? `מחיקת הזמנה #${i.order_id}` : `עדכון הזמנה #${i.order_id} (${orderName(i.order_id)}): ${changes(i, ['order_id', 'deleted'])}`;
    case 'add_payment': return `תשלום ${ils(i.amount)}${i.method ? ` ב${METHOD_HE[i.method] || i.method}` : ''} על הזמנה #${i.order_id} (${orderName(i.order_id)})${i.paid_on ? `, ${i.paid_on}` : ''}`;
    case 'delete_payment': return `ביטול תשלום #${i.payment_id}`;
    case 'add_finance_entry': return `${i.kind === 'income' ? 'הכנסה' : 'הוצאה'}: ${i.title}, ${ils(i.amount)} (${i.category || 'כללי'}), ${i.entry_date || 'היום'}${REC_HE[i.recurrence] ? `, ${REC_HE[i.recurrence]}` : ''}`;
    case 'update_finance_entry': return i.deleted === true ? `מחיקת רשומה #${i.entry_id} מספר ההכנסות וההוצאות` : `עדכון רשומה #${i.entry_id}: ${changes(i, ['entry_id', 'deleted'])}`;
    case 'create_task': return `משימה: ${i.title}${i.due_date ? `, עד ${i.due_date}` : ''}${i.priority === 'high' ? ' (דחוף)' : ''}`;
    case 'update_task': return i.deleted === true ? `מחיקת משימה #${i.task_id}` : i.status === 'done' && Object.keys(i).length === 2 ? `סימון משימה #${i.task_id} כבוצעה` : `עדכון משימה #${i.task_id}: ${changes(i, ['task_id', 'deleted'])}`;
    case 'reply_to_ticket': return `תשובה לפנייה #${i.ticket_id}: "${i.body}"${i.close ? ' וסגירתה' : ''}`;
    case 'my_devices_command': return `פקודה למכשירים שלך: ${i.text}`;
    case 'create_customer': return `חשבון לקוח חדש במערכת: ${i.full_name}${i.phone ? `, ${i.phone}` : ''}${i.email ? `, ${i.email}` : ''}`;
    case 'add_device': return `שיוך מכשיר ${prettyMac(i.mac)} ללקוח ${userName(i.user_id)}${i.name ? ` בשם "${i.name}"` : ''}${i.relay_count ? `, ${i.relay_count} ערוצים` : ''}${Array.isArray(i.channel_names) && i.channel_names.length ? ` (${i.channel_names.join(', ')})` : ''}`;
    default: return describeOfficeProposal(name, i, proposals) ?? describePersonalProposal(name, i) ?? `${name} ${JSON.stringify(i)}`;
  }
}

// The report line after a proposal ran, from the tool's own result. Pure.
export function describeResult(name, input, out) {
  const i = input || {}; const o = out || {};
  switch (name) {
    case 'create_lead': return `✅ נפתח ליד #${o.lead_id}: ${o.name || i.name}`;
    case 'create_order': return `✅ נפתחה הזמנה #${o.order_id}${o.lead_name ? ` ל${o.lead_name}` : ''}: ${o.description || i.description}, ${ils(o.amount ?? i.amount)}`;
    case 'add_payment': return `✅ נרשם תשלום #${o.payment_id}: ${ils(o.amount ?? i.amount)}${o.lead_name ? ` מ${o.lead_name}` : ''} על ${o.order || `הזמנה #${i.order_id}`}`;
    case 'add_finance_entry': return `✅ נרשמה ${i.kind === 'income' ? 'הכנסה' : 'הוצאה'} #${o.entry_id}: ${i.title}, ${ils(i.amount)}`;
    case 'create_task': return `✅ נפתחה משימה #${o.task_id}: ${o.title || i.title}${o.due_date ? ` (עד ${o.due_date})` : ''}`;
    case 'reply_to_ticket': return `✅ נשלחה תשובה לפנייה #${i.ticket_id}${o.delivered_via ? ` (${o.delivered_via})` : ''}`;
    case 'my_devices_command': return o.ok ? `✅ ${(o.done || []).join(', ')}${o.unacked ? ' — המכשיר לא אישר' : ''}` : `⚠️ ${o.clarification || 'הפקודה לא הובנה'}`;
    case 'create_customer': return `✅ נפתח חשבון לקוח #${o.user_id}: ${o.full_name || i.full_name}${o.phone ? `, ${o.phone}` : ''}`;
    case 'add_device': return `✅ מכשיר #${o.device_id} (${prettyMac(i.mac)}) שויך ל${o.customer || `לקוח #${i.user_id}`}: ${o.channels} ערוצים, קודי טלפון ${(o.ivr_codes || []).join(', ')}${o.waiting ? ' — המכשיר עוד לא מחובר; ייכנס לפעולה כשיתחבר' : ''}`;
    default: return describeOfficeResult(name, i, o) ?? describePersonalResult(name, i, o) ?? `✅ ${describeProposal(name, i)}`;
  }
}

const MAX_TOOL_ROUNDS = 10;
const HISTORY_HOURS = 6;
const HISTORY_MAX = 30;
const RESULT_MAX_CHARS = 7000;

// ── memory: the chat itself ───────────────────────────────────────────
// The last hours of this number's WhatsApp traffic as alternating turns; the
// message being handled now is left out (it is appended by the caller).
// Pure helper (unit-tested): rows oldest-first → messages for the API.
export function historyToMessages(rows) {
  const out = [];
  for (const r of rows) {
    const role = r.direction === 'in' ? 'user' : 'assistant';
    const body = String(r.body || '').trim();
    if (!body) continue;
    if (!out.length && role === 'assistant') continue; // the thread must open with the admin
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += `\n${body}`;
    else out.push({ role, content: body });
  }
  // The thread must end with an assistant turn so the new message follows it.
  if (out.length && out[out.length - 1].role === 'user') out.pop();
  return out;
}

export async function loadHistory({ phone, excludeWaId }) {
  const rows = await query(
    `SELECT direction, body FROM whatsapp_messages
      WHERE phone = ? AND created_at >= UTC_TIMESTAMP() - INTERVAL ? HOUR
        AND (wa_message_id IS NULL OR wa_message_id <> ?)
        AND NOT (direction = 'out' AND status = 'failed')
        AND kind <> 'ticket_alert'
      ORDER BY id DESC LIMIT ?`,
    [phone, HISTORY_HOURS, excludeWaId || '', HISTORY_MAX],
  );
  return historyToMessages(rows.reverse());
}

// Is this message part of a conversation already under way? True when the admin
// wrote anything else in the last CONVERSATION_MIN minutes — not counting the steps
// of getting in (the "מנהל" choice and the code), which come before every first question.
export const CONVERSATION_MIN = 5;
export async function midConversation({ phone, excludeWaId }) {
  const [r] = await query(
    `SELECT COUNT(*) AS n FROM whatsapp_messages
      WHERE phone = ? AND direction = 'in' AND created_at >= UTC_TIMESTAMP() - INTERVAL ? MINUTE
        AND (wa_message_id IS NULL OR wa_message_id <> ?)
        AND kind <> 'button' AND body <> '[קוד אימות]' AND body NOT REGEXP '^(מנהל|#|1|2|לקוח)$'`,
    [phone, CONVERSATION_MIN, excludeWaId || ''],
  );
  return Number(r?.n || 0) > 0;
}

// ── what the secretary can do ────────────────────────────────────────
const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const N = (description) => ({ type: 'number', description });
const I = (description) => ({ type: 'integer', description });
const B = (description) => ({ type: 'boolean', description });
const DATE = (description) => S(`${description} — YYYY-MM-DD`);

export const TOOLS = [
  { name: 'find_contacts', description: 'חיפוש ליד/לקוח במערכת לפי שם (גם חלקי) או טלפון. מחזיר לידים מה-CRM וגם חשבונות לקוח במערכת (users). תמיד לחפש לפני שפותחים ליד חדש או הזמנה לשם שלא ברשימה.',
    input_schema: { type: 'object', properties: { q: S('שם או טלפון') }, required: ['q'] } },
  { name: 'lead_details', description: 'כרטיס ליד מלא: פרטים, כל ההזמנות והתשלומים שלו.',
    input_schema: { type: 'object', properties: { lead_id: I('מזהה הליד') }, required: ['lead_id'] } },
  { name: 'list_open_orders', description: 'הזמנות פתוחות (כולן, או של ליד אחד) עם מה ששולם על כל אחת.',
    input_schema: { type: 'object', properties: { lead_id: I('לסינון לליד אחד (אופציונלי)') } } },
  { name: 'finance_summary', description: 'סיכום ספר ההכנסות וההוצאות לתקופה: סה"כ הכנסות, הוצאות, נטו, לפי קטגוריה, והרשומות האחרונות בתקופה.',
    input_schema: { type: 'object', properties: { from: DATE('מתאריך'), to: DATE('עד תאריך'), kind: S('income / expense (אופציונלי)', { enum: ['income', 'expense'] }) }, required: ['from', 'to'] } },
  { name: 'list_tasks', description: 'לוח המשימות של המשרד: משימות פתוחות, באיחור, או הכול.',
    input_schema: { type: 'object', properties: { only: S('open = לא בוצעו (ברירת מחדל), overdue = באיחור, all = הכול', { enum: ['open', 'overdue', 'all'] }), q: S('מילת חיפוש בכותרת (אופציונלי)') } } },
  { name: 'list_support', description: 'פניות בתיבת התמיכה (web / phone / whatsapp): חדשות, או לפי סטטוס.',
    input_schema: { type: 'object', properties: { status: S('new (ברירת מחדל) / read / closed', { enum: ['new', 'read', 'closed'] }), limit: I('עד 20') } } },
  { name: 'customer_details', description: 'חשבון לקוח במערכת: טלפונים, מכשירים (מחובר/מנותק) והממסרים עם מצבם הנוכחי.',
    input_schema: { type: 'object', properties: { user_id: I('מזהה הלקוח (users.id)') }, required: ['user_id'] } },
  { name: 'system_status', description: 'מצב המערכת: מכשירים מחוברים מתוך הפעילים, פקודות ממתינות/נכשלו ב-24 שעות, מכשירים עם שגיאת סנכרון.',
    input_schema: { type: 'object', properties: {} } },

  { name: 'create_lead', description: 'פתיחת ליד (מתעניין / לקוח חדש) ב-CRM. לחפש קודם עם find_contacts כדי לא לפתוח כפול.',
    input_schema: { type: 'object', properties: {
      name: S('שם מלא'), phone: S('טלפון (אופציונלי)'), email: S('אימייל (אופציונלי)'), city: S('עיר (אופציונלי)'), notes: S('הערות (אופציונלי)'),
      devices_count: I('כמה מכשירים מעוניין (אופציונלי)'), device_channels: S('כמה ערוצים במכשיר: 1-4 (אופציונלי)', { enum: ['1', '2', '3', '4'] }),
      status: S('new (ברירת מחדל) / interested / customer', { enum: CRM_STATUSES }), follow_up: DATE('תאריך מעקב (אופציונלי)'),
    }, required: ['name'] } },
  { name: 'update_lead', description: 'עדכון ליד: פרטים, סטטוס, תאריך מעקב, הוספת הערה, או העברה לארכיון (deleted=true) / שחזור.',
    input_schema: { type: 'object', properties: {
      lead_id: I('מזהה הליד'), name: S('שם חדש'), phone: S('טלפון'), email: S('אימייל'), city: S('עיר'),
      status: S('סטטוס', { enum: CRM_STATUSES }), follow_up: S('תאריך מעקב YYYY-MM-DD, או "" לביטול'),
      notes: S('החלפת ההערות כולן'), notes_append: S('שורה להוסיף להערות (עם תאריך היום)'), deleted: B('true = לארכיון, false = שחזור'),
    }, required: ['lead_id'] } },
  { name: 'create_order', description: 'פתיחת הזמנה לליד/לקוח (הופך אותו ללקוח). הסכום בשקלים.',
    input_schema: { type: 'object', properties: { lead_id: I('מזהה הליד'), description: S('מה הוזמן, למשל: 4 בקרים 4 ערוצים'), amount: N('סכום ההזמנה בשקלים'), notes: S('הערה (אופציונלי)') }, required: ['lead_id', 'description', 'amount'] } },
  { name: 'update_order', description: 'עדכון הזמנה: תיאור, סכום, סטטוס (open / delivered = סופקה / cancelled = בוטלה), הערה, או מחיקה (deleted=true).',
    input_schema: { type: 'object', properties: { order_id: I('מזהה ההזמנה'), description: S('תיאור'), amount: N('סכום'), status: S('סטטוס', { enum: ['open', 'delivered', 'cancelled'] }), notes: S('הערה'), deleted: B('true = מחיקה רכה') }, required: ['order_id'] } },
  { name: 'add_payment', description: 'רישום תשלום על הזמנה. אם ללקוח כמה הזמנות פתוחות ולא נאמר על איזו — לשאול.',
    input_schema: { type: 'object', properties: { order_id: I('מזהה ההזמנה'), amount: N('הסכום ששולם'), method: S('אמצעי תשלום', { enum: PAYMENT_METHODS }), paid_on: DATE('תאריך התשלום (ברירת מחדל היום)'), note: S('הערה (אופציונלי)') }, required: ['order_id', 'amount'] } },
  { name: 'delete_payment', description: 'ביטול רישום תשלום (מחיקה רכה). רק כשהמנהל ביקש במפורש.',
    input_schema: { type: 'object', properties: { payment_id: I('מזהה התשלום') }, required: ['payment_id'] } },
  { name: 'add_finance_entry', description: 'רישום הכנסה או הוצאה בספר ההכנסות וההוצאות (לא תשלום על הזמנה — לזה add_payment).',
    input_schema: { type: 'object', properties: {
      kind: S('income = הכנסה, expense = הוצאה', { enum: ['income', 'expense'] }), title: S('על מה'), amount: N('סכום בשקלים'),
      category: S('קטגוריה — אחת הקיימות אם מתאימה, אחרת "כללי"'), entry_date: DATE('תאריך (ברירת מחדל היום)'),
      recurrence: S('once (ברירת מחדל) / monthly / yearly', { enum: ['once', 'monthly', 'yearly'] }), note: S('הערה (אופציונלי)'),
    }, required: ['kind', 'title', 'amount'] } },
  { name: 'update_finance_entry', description: 'עדכון רשומה בספר ההכנסות וההוצאות, או מחיקתה (deleted=true).',
    input_schema: { type: 'object', properties: { entry_id: I('מזהה הרשומה'), title: S('על מה'), amount: N('סכום'), category: S('קטגוריה'), entry_date: DATE('תאריך'), recurrence: S('תדירות', { enum: ['once', 'monthly', 'yearly'] }), note: S('הערה'), deleted: B('true = מחיקה רכה') }, required: ['entry_id'] } },
  { name: 'create_task', description: 'משימה / תזכורת בלוח המשימות של המשרד ("תזכיר לי", "לטפל ב…", "להתקשר ל…").',
    input_schema: { type: 'object', properties: { title: S('כותרת קצרה'), notes: S('פירוט (אופציונלי)'), due_date: DATE('תאריך יעד (אופציונלי)'), priority: S('low / normal / high', { enum: ['low', 'normal', 'high'] }), user_id: I('לקוח קשור (users.id, אופציונלי)') }, required: ['title'] } },
  { name: 'update_task', description: 'עדכון משימה: סימון כבוצעה (status=done), תאריך, עדיפות, כותרת, או מחיקה.',
    input_schema: { type: 'object', properties: { task_id: I('מזהה המשימה'), title: S('כותרת'), notes: S('פירוט'), status: S('open / in_progress / done', { enum: ['open', 'in_progress', 'done'] }), due_date: S('YYYY-MM-DD או "" לביטול'), priority: S('עדיפות', { enum: ['low', 'normal', 'high'] }), deleted: B('true = מחיקה רכה') }, required: ['task_id'] } },
  { name: 'reply_to_ticket', description: 'תשובה ללקוח על פנייה בתיבת התמיכה, במילים שהמנהל הכתיב (הלקוח מקבל אותה באימייל / בוואטסאפ). לכתוב רק מה שהמנהל אמר לענות.',
    input_schema: { type: 'object', properties: { ticket_id: I('מזהה הפנייה'), body: S('נוסח התשובה'), close: B('true = לסגור את הפנייה אחרי התשובה') }, required: ['ticket_id', 'body'] } },
  { name: 'create_customer', description: 'פתיחת חשבון לקוח חדש במערכת (users) — מי שמקבל מכשיר ושולט בו בטלפון, באתר ובוואטסאפ. זה לא ליד ב-CRM. לחפש קודם עם find_contacts שאין כבר חשבון כזה.',
    input_schema: { type: 'object', properties: { full_name: S('שם מלא'), phone: S('טלפון של הלקוח — ממנו יזוהה בטלפון ובוואטסאפ'), email: S('אימייל Google לכניסה לאתר (אופציונלי)'), notes: S('הערות (אופציונלי)') }, required: ['full_name', 'phone'] } },
  { name: 'add_device', description: 'שיוך מכשיר Shelly לחשבון לקוח לפי כתובת ה-MAC שעל המכשיר (12 תווים 0-9 A-F). עובד גם כשהמכשיר עוד לא מחובר — הוא ייכנס לפעולה כשיתחבר. מספר הערוצים נלקח מהמכשיר או מהמלאי; relay_count רק אם המערכת ביקשה אותו.',
    input_schema: { type: 'object', properties: { user_id: I('מזהה חשבון הלקוח (users.id) — מ-find_contacts, או המזהה השלילי של create_customer מאותה הודעה'), mac: S('כתובת ה-MAC כפי שנאמרה'), name: S('שם למכשיר (אופציונלי)'), relay_count: I('מספר הערוצים 1-4 — רק למכשיר שאינו במלאי'), channel_names: { type: 'array', items: { type: 'string' }, description: 'שמות לערוצים לפי הסדר (אופציונלי), למשל ["דוד","פלטה"]' } }, required: ['user_id', 'mac'] } },
  { name: 'my_devices_command', description: 'פקודה למכשירים של המנהל עצמו (חשבון הלקוח שלו), כמו "כבה את הדוד" או "הדלק את הפלטה בשש" (גם היא דורשת אישור).',
    input_schema: { type: 'object', properties: { text: S('הפקודה במילים, כפי שנאמרה') }, required: ['text'] } },
  // The rest of the office (services/secretaryOffice.js): customers, devices, quotes, messages, settings, logs.
  ...OFFICE_TOOLS,
  // Beyond the office (services/secretaryPersonal.js): the admin's mailbox, notes, timed reminders.
  ...PERSONAL_TOOLS,
];

// ── what is sent with each message ───────────────────────────────────
// Sixty tool definitions cost ~15,000 tokens on every message that finds the
// prompt cache cold (₪0.55 a message, 2026-12-14). So only the everyday tools are
// loaded; the others are declared with defer_loading and the model finds them with
// the provider's tool search when a request needs one (their names and one line
// each are listed in the rules, so it knows what exists). SECRETARY_TOOL_SEARCH=0
// sends everything, as before.
export const CORE_TOOLS = new Set([
  'find_contacts', 'lead_details', 'customer_details', 'list_open_orders', 'finance_summary', 'list_tasks', 'list_support', 'system_status',
  'create_lead', 'create_order', 'add_payment', 'add_finance_entry', 'create_task', 'update_task', 'reply_to_ticket',
  'customer_devices_command', 'device_details', 'call_customer', 'save_note', 'set_reminder',
]);
const TOOL_SEARCH = { type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' };
export function requestTools(model, { search = env.secretaryMail.toolSearch } = {}) {
  const web = webSearchTool(model);
  if (!search) return [...TOOLS, ...web];
  return [...TOOLS.map((t) => (CORE_TOOLS.has(t.name) ? t : { ...t, defer_loading: true })), TOOL_SEARCH, ...web];
}
// The paragraph that tells the model about the tools it has to look for. It goes
// with the request only when the tool search does (see the fallback in secretaryTurn).
export const toolSearchRules = () => `
כלים: רק הכלים היומיומיים טעונים. כל כלי אחר שמוזכר בכללים קיים — מוצאים אותו עם tool_search_tool_regex (ביטוי רגולרי על שם הכלי, למשל "device|stock" או "quote") ואז קוראים לו כרגיל, באותו תור. לא לומר למנהל שכלי "לא זמין" לפני שחיפשת אותו. הכלים שאינם טעונים (שם — מה הוא עושה):
${toolCatalog()}`;
// One line per tool that is not loaded: its name and the head of its description. Pure.
export const toolCatalog = (tools = TOOLS) => tools.filter((t) => !CORE_TOOLS.has(t.name))
  .map((t) => `${t.name} — ${String(t.description).split(/[.:(]/)[0].trim().slice(0, 70)}`).join('\n');

// ── the tools' bodies ────────────────────────────────────────────────
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const dateOr = (d, fallback) => (ISO.test(String(d || '')) ? d : fallback);
const need = (v, what) => { if (!Number.isInteger(Number(v)) || Number(v) <= 0) throw new Error(`${what} חסר או לא תקין`); return Number(v); };

const READ_TOOLS = new Set(['find_contacts', 'lead_details', 'list_open_orders', 'finance_summary', 'list_tasks', 'list_support', 'customer_details', 'system_status', ...OFFICE_READS, ...PERSONAL_READS]);

// A read runs at once. A write is recorded as a proposal and answered with
// a placeholder id; it runs only in executeProposals(), on the admin's yes.
async function runTool(name, input, ctx) {
  if (READ_TOOLS.has(name)) return runRead(name, input, ctx);
  const key = `${name}:${JSON.stringify(input)}`;
  let idx = ctx.proposals.findIndex((p) => p.key === key);
  // An office write is checked against the database first (prepareOffice): the
  // target must exist, and what the read-back needs is attached by the server.
  // A refusal throws — nothing is recorded and the model hears why.
  if (idx < 0) idx = ctx.proposals.push({ key, name, input: isOfficeTool(name) ? await prepareOffice(name, input, ctx) : isPersonalTool(name) ? await preparePersonal(name, input, ctx) : input }) - 1;
  return {
    not_done: true, recorded_for_confirmation: true,
    ...(DRY_IDS[name] ? { [DRY_IDS[name]]: PLACEHOLDER(idx) } : {}),
    note: 'נרשם להצעה — לא בוצע. המערכת תצרף להודעה שלכם את רשימת הפעולות בניסוח שלה ואת כפתורי האישור, ותבצע בדיוק אותן כשהמנהל יאשר. אל תפרטו את הפעולות בעצמכם ואל תכתבו "לאשר?" — רק משפט הקשר קצר אם צריך, או כלום. מזהה שלילי = רשומה שתיווצר באישור; השתמשו בו בפעולה שתלויה בה (למשל הזמנה לליד החדש).',
  };
}

const DRY_IDS = { create_customer: 'user_id', add_device: 'device_id', create_lead: 'lead_id', create_order: 'order_id', add_payment: 'payment_id', add_finance_entry: 'entry_id', create_task: 'task_id', reply_to_ticket: 'reply_id', ...OFFICE_DRY_IDS, ...PERSONAL_DRY_IDS };
async function runWrite(name, input, ctx) {
  // The model sees exactly what production would return — no probe marker.
  if (ctx.dryRun) return { ok: true, ...(DRY_IDS[name] ? { [DRY_IDS[name]]: 999 } : {}), ...input };
  return runRead(name, input, ctx);
}

// The tool bodies, reads and writes alike.
async function runRead(name, input, ctx) {
  const { admin, actor, who, source } = ctx;
  const via = { via: source, secretary: true };
  if (isOfficeTool(name)) return runOffice(name, input, ctx);
  if (isPersonalTool(name)) return runPersonal(name, input, ctx);
  switch (name) {
    case 'find_contacts': {
      const q = String(input.q || '').trim();
      if (!q) return { leads: [], customers: [] };
      const leads = await findLeads(q, { limit: 10 });
      const digits = q.replace(/\D/g, '');
      const customers = await query(
        `SELECT u.id, u.full_name, u.status,
                (SELECT GROUP_CONCAT(p.phone ORDER BY p.is_primary DESC SEPARATOR ' ') FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL) AS phones,
                (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.device_type <> 'demo') AS devices
           FROM users u
          WHERE u.full_name LIKE ? ${digits.length >= 7 ? 'OR EXISTS (SELECT 1 FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL AND p.phone LIKE ?)' : ''}
          ORDER BY u.id DESC LIMIT 10`,
        digits.length >= 7 ? [`%${q}%`, `%${normalizePhone(digits) || digits}%`] : [`%${q}%`],
      );
      return { leads, customers };
    }
    case 'lead_details': {
      const id = need(input.lead_id, 'lead_id');
      const [lead] = await query('SELECT l.*, u.full_name AS user_name FROM crm_leads l LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?', [id]);
      if (!lead) throw new Error(`אין ליד #${id}`);
      const orders = await query('SELECT id, description, amount, status, notes, created_at FROM crm_orders WHERE lead_id = ? AND deleted_at IS NULL ORDER BY id DESC', [id]);
      const payments = orders.length
        ? await query(`SELECT id, order_id, amount, method, paid_on, note FROM crm_payments WHERE order_id IN (${orders.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY paid_on, id`, orders.map((o) => o.id))
        : [];
      return { ...lead, orders: orders.map((o) => ({ ...o, payments: payments.filter((p) => p.order_id === o.id) })) };
    }
    case 'list_open_orders': {
      const rows = await listOpenOrders({ leadId: input.lead_id ? need(input.lead_id, 'lead_id') : null });
      return { count: rows.length, total: rows.reduce((s, o) => s + Number(o.amount), 0), paid: rows.reduce((s, o) => s + Number(o.paid), 0), orders: rows };
    }
    case 'finance_summary': {
      const from = dateOr(input.from, `${todayStr().slice(0, 7)}-01`); const to = dateOr(input.to, todayStr());
      const f = await getFinance({ from, to, kind: input.kind || undefined });
      const entries = (f.entries || []).slice(0, 40).map((e) => ({ id: e.id, kind: e.kind, title: e.title, amount: e.amount, category: e.category, entry_date: e.entry_date, recurrence: e.recurrence }));
      return { from, to, totals: f.stats?.totals, by_category: f.stats?.by_category, monthly_commitment: f.stats?.monthly_commitment, entries };
    }
    case 'list_tasks': {
      const only = input.only || 'open';
      const cond = ['t.deleted_at IS NULL'];
      const params = [];
      if (only === 'open') cond.push("t.status <> 'done'");
      if (only === 'overdue') cond.push("t.status <> 'done' AND t.due_date IS NOT NULL AND t.due_date <= CURDATE()");
      if (input.q) { cond.push('(t.title LIKE ? OR t.notes LIKE ?)'); params.push(`%${input.q}%`, `%${input.q}%`); }
      return query(`SELECT t.id, t.title, t.notes, t.status, t.priority, t.due_date, a.name AS assignee, u.full_name AS customer
                      FROM admin_tasks t LEFT JOIN admins a ON a.id = t.assignee_id LEFT JOIN users u ON u.id = t.user_id
                     WHERE ${cond.join(' AND ')} ORDER BY (t.status = 'done'), t.sort_order, t.id DESC LIMIT 40`, params);
    }
    case 'list_support': {
      const status = ['new', 'read', 'closed'].includes(input.status) ? input.status : 'new';
      const limit = Math.min(20, Math.max(1, Number(input.limit) || 10));
      return query(`SELECT m.id, m.source, m.phone, m.topic, LEFT(COALESCE(m.transcript, m.body), 300) AS body, m.status, m.created_at, u.full_name AS customer,
                           (SELECT COUNT(*) FROM support_replies r WHERE r.message_id = m.id AND r.deleted_at IS NULL) AS replies
                      FROM support_messages m LEFT JOIN users u ON u.id = m.user_id
                     WHERE m.deleted_at IS NULL AND m.status = ? ORDER BY m.id DESC LIMIT ?`, [status, limit]);
    }
    case 'customer_details': {
      const id = need(input.user_id, 'user_id');
      const [u] = await query('SELECT id, full_name, status, email, language, notes, created_at FROM users WHERE id = ?', [id]);
      if (!u) throw new Error(`אין לקוח #${id}`);
      u.phones = await query('SELECT phone, label, is_primary FROM user_phones WHERE user_id = ? AND deleted_at IS NULL', [id]);
      u.devices = await query("SELECT id, name, device_uid AS mac, relay_count, is_online, is_enabled, last_seen_at, sync_status FROM devices WHERE user_id = ? AND device_type <> 'demo'", [id]);
      u.relays = await query('SELECT r.id, r.name, r.ivr_digit, r.current_state, r.device_id FROM relays r WHERE r.user_id = ? AND r.is_enabled = TRUE AND r.deleted_at IS NULL ORDER BY r.ivr_digit, r.sort_order', [id]);
      const [sc] = await query('SELECT COUNT(*) AS n, COALESCE(SUM(is_enabled), 0) AS enabled FROM schedules WHERE user_id = ? AND deleted_at IS NULL', [id]);
      u.schedules = { total: Number(sc.n), enabled: Number(sc.enabled) };
      return u;
    }
    case 'system_status': {
      const [[online], [total], [pending], [failed]] = await Promise.all([
        query("SELECT COUNT(*) AS n FROM devices WHERE is_online = TRUE AND is_enabled = TRUE AND device_type <> 'demo'"),
        query("SELECT COUNT(*) AS n FROM devices WHERE is_enabled = TRUE AND device_type <> 'demo'"),
        query("SELECT COUNT(*) AS n FROM commands WHERE status IN ('pending','sent')"),
        query("SELECT COUNT(*) AS n FROM commands WHERE status = 'failed' AND requested_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR"),
      ]);
      const offline = await query("SELECT d.id, d.name, u.full_name AS customer, d.last_seen_at FROM devices d JOIN users u ON u.id = d.user_id WHERE d.is_online = FALSE AND d.is_enabled = TRUE AND d.device_type <> 'demo' ORDER BY d.last_seen_at DESC LIMIT 15");
      return { devices_online: online.n, devices_total: total.n, commands_pending: pending.n, commands_failed_24h: failed.n, offline_devices: offline };
    }

    case 'create_lead': {
      const r = await createLead({ name: input.name, phone: input.phone || null, email: input.email || null, city: input.city || null, notes: input.notes || null, devices: devicesCsv(input.devices_count, input.device_channels), follow_up: dateOr(input.follow_up, null), source: `secretary_${source}`, actor });
      if (input.status && CRM_STATUSES.includes(input.status) && input.status !== 'new') await query('UPDATE crm_leads SET status = ?, updated_by = ? WHERE id = ?', [input.status, actor, r.id]);
      await logAction(who, 'crm_lead_create', 'crm_lead', r.id, { after: { name: r.name, ...via } });
      return { ok: true, lead_id: r.id, name: r.name };
    }
    case 'update_lead': {
      const id = need(input.lead_id, 'lead_id');
      const [cur] = await query('SELECT id, notes FROM crm_leads WHERE id = ?', [id]);
      if (!cur) throw new Error(`אין ליד #${id}`);
      const f = {};
      for (const k of ['name', 'phone', 'email', 'city', 'notes']) if (input[k] !== undefined) f[k] = input[k] === '' ? null : String(input[k]).trim();
      if (f.phone) f.phone = normalizePhone(f.phone) || f.phone.slice(0, 20);
      if (input.status !== undefined) { if (!CRM_STATUSES.includes(input.status)) throw new Error('סטטוס לא תקין'); f.status = input.status; }
      if (input.follow_up !== undefined) f.follow_up = input.follow_up ? dateOr(input.follow_up, null) : null;
      if (input.notes_append) f.notes = `${f.notes ?? cur.notes ?? ''}${(f.notes ?? cur.notes) ? '\n' : ''}${todayStr()}: ${String(input.notes_append).trim()}`.slice(0, 5000);
      if (input.deleted !== undefined) f.deleted_at = input.deleted ? new Date() : null;
      if (!Object.keys(f).length) throw new Error('אין מה לעדכן');
      f.updated_at = new Date(); f.updated_by = actor;
      await query(`UPDATE crm_leads SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(f), id]);
      await logAction(who, 'crm_lead_update', 'crm_lead', id, { after: { ...input, ...via } });
      return { ok: true, lead_id: id, updated: Object.keys(f).filter((k) => !/^updated_/.test(k)) };
    }
    case 'create_order': {
      const r = await createOrder({ leadId: need(input.lead_id, 'lead_id'), description: input.description, amount: input.amount, notes: input.notes || null, actor });
      await logAction(who, 'crm_order_create', 'crm_order', r.id, { after: { lead_id: r.lead_id, description: r.description, amount: r.amount, ...via } });
      return { ok: true, order_id: r.id, lead_name: r.lead_name, description: r.description, amount: r.amount };
    }
    case 'update_order': {
      const id = need(input.order_id, 'order_id');
      const f = {};
      if (input.description !== undefined) f.description = String(input.description).trim().slice(0, 255);
      if (input.amount !== undefined) { const a = Number(input.amount); if (!Number.isFinite(a) || a < 0) throw new Error('סכום לא תקין'); f.amount = a; }
      if (input.status !== undefined) { if (!['open', 'delivered', 'cancelled'].includes(input.status)) throw new Error('סטטוס לא תקין'); f.status = input.status; }
      if (input.notes !== undefined) f.notes = input.notes || null;
      if (input.deleted !== undefined) f.deleted_at = input.deleted ? new Date() : null;
      if (!Object.keys(f).length) throw new Error('אין מה לעדכן');
      // a changed description or amount retires the proforma on file (see admin PATCH /crm/orders/:id)
      if (f.description !== undefined || f.amount !== undefined) Object.assign(f, { proforma_number: null, proforma_url: null, proforma_amount: null, proforma_at: null, proforma_sent_at: null });
      Object.assign(f, await staleItemsAfterEdit(id, f)); // …and the catalog lines that no longer describe the order
      f.updated_at = new Date(); f.updated_by = actor;
      const r = await query(`UPDATE crm_orders SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(f), id]);
      if (!r.affectedRows) throw new Error(`אין הזמנה #${id}`);
      await logAction(who, 'crm_order_update', 'crm_order', id, { after: { ...input, ...via } });
      return { ok: true, order_id: id };
    }
    case 'add_payment': {
      const r = await addPayment({ orderId: need(input.order_id, 'order_id'), amount: input.amount, method: PAYMENT_METHODS.includes(input.method) ? input.method : 'cash', paidOn: dateOr(input.paid_on, todayStr()), note: input.note || null, actor });
      await logAction(who, 'crm_payment_create', 'crm_payment', r.id, { after: { order_id: r.order_id, amount: r.amount, method: r.method, paid_on: r.paid_on, ...via } });
      return { ok: true, payment_id: r.id, lead_name: r.lead_name, order: r.description, amount: r.amount, paid_on: r.paid_on };
    }
    case 'delete_payment': {
      const id = need(input.payment_id, 'payment_id');
      const r = await query('UPDATE crm_payments SET deleted_at = UTC_TIMESTAMP() WHERE id = ? AND deleted_at IS NULL', [id]);
      if (!r.affectedRows) throw new Error(`אין תשלום #${id}`);
      await logAction(who, 'crm_payment_delete', 'crm_payment', id, { ...via });
      return { ok: true, payment_id: id };
    }
    case 'add_finance_entry': {
      const e = { kind: input.kind, title: input.title, amount: input.amount, category: String(input.category || '').trim() || 'כללי', entry_date: dateOr(input.entry_date, todayStr()), recurrence: input.recurrence || 'once', note: input.note || null, admin_id: admin.id };
      const r = await createFinanceEntry(e);
      await logAction(who, 'finance.create', 'finance_entry', r.id, { after: { ...e, ...via } });
      return { ok: true, entry_id: r.id, ...e };
    }
    case 'update_finance_entry': {
      const id = need(input.entry_id, 'entry_id');
      if (input.deleted === true) {
        await softDeleteFinanceEntry(id);
        await logAction(who, 'finance.delete', 'finance_entry', id, { ...via });
        return { ok: true, entry_id: id, deleted: true };
      }
      const body = {};
      for (const k of ['title', 'amount', 'category', 'entry_date', 'recurrence', 'note']) if (input[k] !== undefined) body[k] = input[k];
      if (!Object.keys(body).length) throw new Error('אין מה לעדכן');
      await updateFinanceEntry(id, body);
      await logAction(who, 'finance.update', 'finance_entry', id, { after: { ...body, ...via } });
      return { ok: true, entry_id: id, updated: Object.keys(body) };
    }
    case 'create_task': {
      const title = String(input.title || '').trim();
      if (title.length < 2) throw new Error('כותרת חסרה');
      const [mn] = await query('SELECT COALESCE(MIN(sort_order), 0) - 1 AS s FROM admin_tasks WHERE deleted_at IS NULL');
      const f = { title: title.slice(0, 200), notes: input.notes || null, status: 'open', priority: ['low', 'normal', 'high'].includes(input.priority) ? input.priority : 'normal', due_date: dateOr(input.due_date, null), assignee_id: admin.id, user_id: input.user_id ? Number(input.user_id) : null, sort_order: mn.s, created_by: actor };
      const r = await query(`INSERT INTO admin_tasks (${Object.keys(f).join(',')}) VALUES (${Object.keys(f).map(() => '?').join(',')})`, Object.values(f));
      await logAction(who, 'task_create', 'admin_task', r.insertId, { after: { title: f.title, due_date: f.due_date, ...via } });
      return { ok: true, task_id: r.insertId, title: f.title, due_date: f.due_date };
    }
    case 'update_task': {
      const id = need(input.task_id, 'task_id');
      const f = {};
      if (input.title !== undefined) f.title = String(input.title).trim().slice(0, 200);
      if (input.notes !== undefined) f.notes = input.notes || null;
      if (input.status !== undefined) { if (!['open', 'in_progress', 'done'].includes(input.status)) throw new Error('סטטוס לא תקין'); f.status = input.status; f.done_at = input.status === 'done' ? new Date() : null; }
      if (input.due_date !== undefined) f.due_date = input.due_date ? dateOr(input.due_date, null) : null;
      if (input.priority !== undefined) { if (!['low', 'normal', 'high'].includes(input.priority)) throw new Error('עדיפות לא תקינה'); f.priority = input.priority; }
      if (input.deleted !== undefined) f.deleted_at = input.deleted ? new Date() : null;
      if (!Object.keys(f).length) throw new Error('אין מה לעדכן');
      f.updated_at = new Date(); f.updated_by = actor;
      const r = await query(`UPDATE admin_tasks SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(f), id]);
      if (!r.affectedRows) throw new Error(`אין משימה #${id}`);
      await logAction(who, 'task_update', 'admin_task', id, { after: { ...input, ...via } });
      return { ok: true, task_id: id };
    }
    case 'reply_to_ticket': {
      const id = need(input.ticket_id, 'ticket_id');
      const body = cleanReplyBody(input.body);
      if (!body) throw new Error('נוסח התשובה חסר');
      const [m] = await query('SELECT id, user_id, status, source, phone FROM support_messages WHERE id = ? AND deleted_at IS NULL', [id]);
      if (!m) throw new Error(`אין פנייה #${id}`);
      const replyId = await insertReply({ messageId: id, sender: 'admin', authorId: admin.id, body, createdBy: actor });
      const status = input.close ? 'closed' : (m.status === 'new' ? 'read' : m.status);
      if (status !== m.status) await query('UPDATE support_messages SET status = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [status, actor, id]);
      await logAction(who, 'support_reply', 'support_message', id, { reply_id: replyId, ...via });
      if (m.user_id && m.source !== 'phone') notifyUserOfReply({ userId: m.user_id, messageId: id, body });
      if (m.source === 'whatsapp') {
        const { notifyWhatsappReply } = await import('../whatsapp/bot.js');
        notifyWhatsappReply({ phone: m.phone, userId: m.user_id, messageId: id, body }).catch((e) => console.error('whatsapp reply push failed:', e.message));
      }
      return { ok: true, reply_id: replyId, ticket_id: id, status, delivered_via: m.source === 'whatsapp' ? 'whatsapp' : (m.user_id && m.source !== 'phone' ? 'email' : 'note only — a phone ticket has no address') };
    }
    case 'my_devices_command': {
      if (!ctx.userId) throw new Error('למספר הזה אין חשבון לקוח עם מכשירים');
      const interp = await interpretCommand({ userId: ctx.userId, text: String(input.text || ''), phone: ctx.phone, source });
      if (!interp.understood) return { ok: false, clarification: interp.clarification };
      const { results, unacked } = await runNluActions({ userId: ctx.userId, actions: interp.actions, tz: interp.tz, source, actor: who });
      return { ok: true, done: interp.actions.map((a) => a.summary), results: results.map((r) => ({ relay: r.relay_name, action: r.action, status: r.status, reason: r.fail_reason || null })), unacked };
    }
    case 'create_customer': {
      const full_name = String(input.full_name || '').trim();
      if (full_name.length < 2 || full_name.length > 100) throw new Error('שם הלקוח חסר');
      const phone = normalizePhone(String(input.phone || ''));
      if (!isValidIsraeliPhone(phone)) throw new Error('מספר הטלפון אינו תקין');
      const [taken] = await query('SELECT user_id FROM user_phones WHERE phone = ? AND deleted_at IS NULL LIMIT 1', [phone]);
      if (taken) throw new Error(`המספר ${phone} כבר שייך לחשבון לקוח #${taken.user_id}`);
      const { createUser } = await import('./users.js');
      // A random PIN completes the account (it gates the phone menu only when the
      // customer turns that on, and they set their own in הגדרות) — never reported.
      const user = await createUser({ full_name, pin: String(crypto.randomInt(0, 10000)).padStart(4, '0'), notes: input.notes || null, email: input.email || null, actor });
      // Same as the admin panel: a phone the admin gives is verified at once.
      await query('INSERT INTO user_phones (user_id, phone, is_primary, verified_at, created_by) VALUES (?,?,1,UTC_TIMESTAMP(),?)', [user.id, phone, actor]);
      await logAction(who, 'create', 'user', user.id, { after: { full_name, phones: [phone], ...via } });
      return { ok: true, user_id: user.id, full_name, phone };
    }
    case 'add_device': {
      const userId = need(input.user_id, 'user_id');
      const mac = cleanMac(input.mac);
      if (!mac) throw new Error('כתובת ה-MAC אינה תקינה — 12 תווים, ספרות ו-A עד F');
      const [u] = await query('SELECT id, full_name FROM users WHERE id = ?', [userId]);
      if (!u) throw new Error(`אין חשבון לקוח #${userId}`);
      const takenRows = await query('SELECT ivr_digit FROM relays WHERE user_id = ?', [userId]);
      const digits = freeIvrDigits(takenRows.map((r) => r.ivr_digit), 4);
      const names = Array.isArray(input.channel_names) ? input.channel_names.map((n) => String(n || '').trim().slice(0, 50)) : [];
      // All four channel slots are offered; the unit keeps the ones it really has.
      const relays = digits.map((d, k) => ({ relay_no: k + 1, ivr_digit: d, name: names[k] || undefined }));
      const { registerShellyDevice } = await import('./devices.js');
      const base = { userId, transport: 'mqtt', mac, name: input.name ? String(input.name).trim().slice(0, 60) : undefined, relays, actor, relay_count: input.relay_count };
      let out; let waiting = false;
      try {
        out = await registerShellyDevice({ ...base, offline: false }); // connected now → verified live
      } catch (e) {
        if (!/לא מחובר/.test(String(e.message))) throw e;
        out = await registerShellyDevice({ ...base, offline: true }); // not connected yet → waits for its first contact
        waiting = true;
      }
      await logAction(who, 'register_shelly', 'device', out.id, { after: { mac, transport: 'mqtt', user_id: userId, offline: waiting, ...via } });
      return { ok: true, device_id: out.id, customer: u.full_name, channels: out.relays, ivr_codes: digits.slice(0, out.relays), waiting };
    }
    default:
      throw new Error(`כלי לא מוכר: ${name}`);
  }
}

// ── the model ─────────────────────────────────────────────────────────
export const RULES = `את/ה המזכיר/ה של משרד זימנא (שעון שבת חכם: בקרים לדוד, פלטה ותאורה עם תזמונים לשבת, מכירה והתקנה ללקוחות בישראל). מנהל-העל כותב לך בוואטסאפ כמו למזכירה אנושית — בעברית חופשית, לפעמים הודעה קולית שתומללה (עם שגיאות תמלול), לפעמים חצי משפט שממשיך את ההודעה הקודמת.

התפקיד: להבין מה המנהל רוצה ולבצע, בעזרת הכלים — ליד חדש, הזמנה, תשלום, הכנסה/הוצאה, משימה/תזכורת, תשובה לפנייה, פתיחת חשבון לקוח חדש במערכת, שיוך מכשיר ללקוח לפי MAC, בירור על לקוח או על המערכת, וכל שאר מה שמנהל-על עושה בפאנל (סעיפים 12–18). יש לך גישה מלאה; כל פעולה נרשמת על שם המנהל.

איך לפעול:
1. שום פעולה לא מתבצעת בלי אישור של המנהל, והאישור נעשה על ידי המערכת, לא על ידך: בקשה ברורה — לקרוא לכלי הכתיבה עם כל הפרטים (סכום, תאריך, קטגוריה וכו'). המערכת לא מבצעת אלא רושמת הצעה, מצרפת להודעה שלך את רשימת הפעולות בניסוח שלה ואת כפתורי האישור, ומבצעת בדיוק אותן כשהמנהל מאשר. לכן בתור כזה: אל תפרטו את הפעולות בטקסט ואל תכתבו "לאשר?" — רק משפט הקשר קצר (למשל: "משה כהן לא קיים — אפתח ליד חדש"), או כלום. פעולה שתלויה ברשומה שטרם נוצרה (הזמנה לליד חדש) — קראו גם לה, עם המזהה השלילי שהוחזר. אחרי שהמנהל אישר, המערכת מדווחת בעצמה; ההודעה הבאה שלו היא בקשה חדשה. "לא"/"בטל" להצעה — המערכת מטפלת. שאלות ובירורים (קריאה בלבד) — לענות מיד, בלי אישור.
2. ספק אמיתי — לשאול שאלה אחת קצרה ולחכות. ספק = חסר פרט הכרחי (סכום להזמנה, על מה ההוצאה), או כמה התאמות לשם, או בקשה שאפשר להבין בשתי דרכים. לא לנחש סכומים. תאריך/קטגוריה/אמצעי תשלום שלא נאמרו — ברירת מחדל סבירה (היום, "כללי", מזומן) בלי לשאול.
3. שם של אדם: קודם לבדוק ברשימת הלידים שבהקשר, ואם אינו שם — find_contacts פעם אחת עם החלק היציב של השם (השם הפרטי או שם המשפחה; תמלול משבש שמות, ולכן חלק מהשם עדיף על השם המלא). אם יש התאמה אחת סבירה — לפעול עליה. אם אין — להזמנה: לפתוח ליד חדש בשם שנאמר ואז את ההזמנה, ולומר למנהל שזה איש קשר חדש (ואפשר להוסיף טלפון/עיר). לא לפתוח ליד כפול.
3א. יש שני סוגי רשומות: ליד ב-CRM (מכירה: הזמנות ותשלומים) וחשבון לקוח במערכת (users: טלפונים, מכשירים, ממסרים). שאלה על מכשירים, חיבור, מצב או תזמונים של לקוח — זה חשבון לקוח: find_contacts ואז customer_details (לא lead_details). רשימת הלידים שבהקשר אינה רשימת חשבונות הלקוח.
3ב. "לקוח חדש" / "משתמש חדש" / "תפתח חשבון" = create_customer (שם + טלפון חובה; בלי טלפון — לשאול). "תוסיף/תשייך מכשיר" עם MAC = add_device על חשבון הלקוח (find_contacts → customers; אם כמה מתאימים — לשאול). לקוח חדש ומכשיר באותה הודעה — שתי הקריאות, השנייה עם המזהה השלילי שהוחזר. את ה-MAC להעביר כפי שנאמר, בלי לתקן ובלי לנחש תווים; אם חסרים תווים (לא 12) — לשאול. הודעה קולית שתומללה משבשת אותיות ומספרים: במקרה כזה לבקש שיכתבו את ה-MAC. המנהל יכול גם לשלוח תמונה של המדבקה שעל המכשיר: המערכת קוראת את ה-MAC מהתמונה ומוסיפה להודעה שורה בסוגריים מרובעים ("MAC שנקרא מהתמונה: …"). להשתמש ב-MAC הזה כמו ב-MAC שנכתב, ולציין במשפט ההקשר שהוא נקרא מהתמונה כדי שהמנהל ישווה למדבקה לפני האישור. כמה כתובות — לשאול איזו. לא נמצאה כתובת — לבקש תמונה ברורה יותר או שיכתבו את ה-MAC. תמונה בלי שם לקוח — לשאול לאיזה לקוח.
4. תשובה קודמת שלך שאלה משהו והמנהל ענה רק את הפרט החסר ("6000", "בביט") — זו תשובה לשאלה; להשלים את הפעולה המקורית.
5. "בטל/תמחק את זה", "לא, זה היה…" — מתייחס לפעולה האחרונה שלך; המזהה נמצא בדיווח הקודם שלך, והביטול הוא update_*/delete_* על אותו מזהה (deleted=true / status=cancelled) — לא רישום מחדש. תיקון ("זה היה 5000") — עדכון אותה רשומה. מחיקה או ביטול — רק על פי בקשה מפורשת של המנהל.
6. ללא ליד לא פותחים הזמנה; ללא הזמנה פתוחה לא רושמים תשלום (אם ללקוח כמה הזמנות פתוחות ולא ברור על איזו — לשאול). הכנסה כללית שאינה על הזמנה — לספר ההכנסות.
7. סכומים בשקלים. "ארבעה בקרים", "ארבע" = 4. "אלפיים" = 2000. תאריכים יחסית להיום ("מחר", "יום שלישי").
8. סגנון: עברית בלבד, קצרה וחמה, כמו הודעת וואטסאפ. בלי הקדמות ובלי לספר מה אתה עומד לבדוק — רק התוצאה. בלי "בשמחה", בלי להסביר מה אתה. דיווח: ✅ בתחילת שורת ביצוע, עם המזהה. שאלה: ❓ ושאלה אחת. אם משהו נכשל — להגיד מה ולמה, בלי מונחים טכניים. עיצוב וואטסאפ בלבד: *מודגש* בכוכבית אחת, בלי markdown (בלי **, בלי #, בלי טבלאות).
9. לא להמציא נתונים — כל מספר שמדווח מגיע מכלי. על שאלות ידע כללי לענות בקצרה.
10. פקודה למכשירים של המנהל עצמו ("כבה את הדוד", "הדלק פלטה בשש") — my_devices_command, גם היא אחרי אישור.
11. את/ה לא שער הכניסה. אם את/ה עונה — מצב מנהל כבר פעיל ואומת על ידי המערכת. לעולם אל תבקש/י קוד, סיסמה או אימות, אל תודיע/י ש"מצב מנהל הופעל", ואל תסביר/י איך הכניסה עובדת — על שאלות כאלה ענה/י: "מצב מנהל כבר פעיל; לכניסה בטביעת אצבע כותבים לקוח ואז מנהל". קוד שהמנהל שלח בטעות — אל תחזור/י עליו.
${OFFICE_RULES}
${PERSONAL_RULES}`;

async function contextBlock(admin) {
  const p = localParts(new Date(), 'Asia/Jerusalem');
  const dow = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'][(p.dow - 1 + 7) % 7] || '';
  const leads = await query('SELECT id, name, phone, city, status FROM crm_leads WHERE deleted_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 60');
  const cats = await query('SELECT DISTINCT category FROM finance_entries WHERE deleted_at IS NULL AND category IS NOT NULL ORDER BY category LIMIT 40');
  const [[open]] = [await query("SELECT COUNT(*) AS n FROM crm_orders WHERE deleted_at IS NULL AND status = 'open'")];
  const [[tickets]] = [await query("SELECT COUNT(*) AS n FROM support_messages WHERE deleted_at IS NULL AND status = 'new'")];
  const [[due]] = [await query("SELECT COUNT(*) AS n FROM admin_tasks WHERE deleted_at IS NULL AND status <> 'done' AND due_date IS NOT NULL AND due_date <= CURDATE()")];
  return `המנהל: ${admin.name} (מנהל-על #${admin.id}). היום: ${todayStr()}, יום ${dow}.
עכשיו במשרד: ${open.n} הזמנות פתוחות, ${tickets.n} פניות חדשות בתמיכה, ${due.n} משימות שהגיע זמנן.
לידים ולקוחות אחרונים ב-CRM (id | שם | טלפון | עיר | סטטוס):
${leads.map((l) => `${l.id} | ${l.name} | ${l.phone || ''} | ${l.city || ''} | ${l.status}`).join('\n') || '(אין)'}
קטגוריות קיימות בספר ההכנסות וההוצאות: ${cats.map((c) => c.category).join(', ') || '(אין עדיין)'}`;
}

// A web search is billed per search, apart from the tokens ($10 per 1,000). Pure.
export const WEB_SEARCH_USD = 0.01;
export const webSearchCostUsd = (usage) => (Number(usage?.server_tool_use?.web_search_requests) || 0) * WEB_SEARCH_USD;

export async function logUsage({ admin, source, text, model, usage }) {
  try {
    await query(
      "INSERT INTO nlu_usage (user_id, phone, source, kind, text, model, input_tokens, output_tokens, cost_usd) VALUES (NULL,?,?,'admin',?,?,?,?,?)",
      [admin.phone ?? null, source, String(text).slice(0, 500), model, totalInputTokens(usage), usage.output_tokens, costUsd(model, usage) + webSearchCostUsd(usage)],
    );
  } catch (e) { console.error('[secretary] usage log failed:', e.message); }
}

// Pure: markdown the model may slip into → WhatsApp's own formatting.
export const toWhatsApp = (t) => String(t || '').replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,3}\s+/gm, '').replace(/^\s*[-*]\s+/gm, '• ').trim();

const clip = (v) => { const s = JSON.stringify(v, (k, x) => (x instanceof Date ? x.toISOString().slice(0, 19) : x)); return s.length > RESULT_MAX_CHARS ? `${s.slice(0, RESULT_MAX_CHARS)}…(קוצר)` : s; };

// One turn of the conversation: the admin's words (text, or a voice note's
// transcript) → the secretary's reply, after whatever tools it needed.
// Never throws on a model miss; returns a Hebrew line to send.
// Returns { text, proposed, proposals }: proposed = writes were asked for; the
// text then ends with their read-back and "לאשר?", and `proposals` is what
// the channel stores and hands to executeProposals() on the admin's yes.
export async function secretaryTurn({ admin, phone, userId = null, text, excludeWaId = null, source = 'whatsapp', dryRun = false, history = null, onTool = null, shortcuts = env.secretaryMail.shortcuts }) {
  const clean = String(text || '').trim().slice(0, 2000);
  const plain = (t) => ({ text: t, proposed: false, proposals: [] });
  if (!clean) return plain('מה לעשות?');
  if (!env.anthropic.apiKey) return plain('המזכירה לא מוגדרת בשרת (ANTHROPIC_API_KEY)');
  if (!(await aiAllowed({}))) return plain('המזכירה לא זמינה כרגע (תקציב ה-AI היומי נגמר)');
  const [{ n: today }] = await query("SELECT COUNT(*) AS n FROM nlu_usage WHERE kind = 'admin' AND phone = ? AND created_at >= UTC_DATE()", [phone]);
  if (Number(today) >= SECRETARY_DAILY_MAX) return plain('הגעתם למכסת הפניות היומית של המזכירה');
  // The admin is re-checked on every turn: a revoked number writes nothing.
  assertAdminLive(admin, await adminByPhone(phone));
  if (await isLockedDown()) return plain(LOCKED_MSG);

  const ctx = { admin: { ...admin, phone }, actor: `admin:${admin.id}`, who: { type: 'admin', id: admin.id }, userId, phone, source, dryRun, proposals: [], calls: [] };
  const model = env.anthropic.model;
  // A question asked before, whose plan is remembered (services/secretaryShortcuts.js):
  // its one read tool runs fresh and a small model words the result — the large
  // model and its rules are not called at all. Anything else takes the path below.
  const findTool = (n) => TOOLS.find((t) => t.name === n);
  const isRead = (n) => READ_TOOLS.has(n);
  const shortcutsOn = shortcuts && !dryRun && history == null;
  // "לא, התכוונתי…" right after a shortcut answered: that shortcut was wrong for
  // these words — it is blocked for good, and this message goes to the full secretary.
  if (shortcutsOn) await rejectLastShortcut({ phone, text: clean });
  // A shortcut answers — and a plan is learned — only for the message that OPENS a
  // conversation: nothing from the admin in the minutes before it. In the middle of
  // one, the same words can mean something else ("מה פתוח?" after talking about
  // quotes is not about orders), and only the full secretary reads what was said.
  // It also costs little there: the expensive message is the first one, which finds
  // the prompt cache cold; the ones that follow it are a few agorot each.
  const useShortcuts = shortcutsOn && !(await midConversation({ phone, excludeWaId }));
  if (useShortcuts) {
    const fast = await tryShortcut({
      phone,
      text: clean, findTool, isRead, run: (n, i) => runRead(n, i, ctx),
      // nlu_usage.source takes the channel only; a shortcut answer is told apart by its model (the small one)
      logUsage: (m, usage) => logUsage({ admin: ctx.admin, source, text: clean, model: m, usage }),
    });
    if (fast) return plain(toWhatsApp(fast));
  }
  const client = new Anthropic({ apiKey: env.anthropic.apiKey });
  let tools = requestTools(model);
  let plainTools = !tools.some((t) => t.defer_loading);
  const office = `${await contextBlock(admin)}\n${await personalContext(admin)}`;
  const systemFor = (plain) => [
    { type: 'text', text: plain ? RULES : `${RULES}${toolSearchRules()}`, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: office },
  ];
  let system = systemFor(plainTools);
  let pauses = 0;
  const opening = [...(history ?? await loadHistory({ phone, excludeWaId })), { role: 'user', content: clean }];
  let messages = [...opening];
  // The reply is the text of the LAST model response: what it writes before a
  // tool call ("אבדוק…") is narration, not an answer, and stays out of the chat.
  let replies = [];
  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    let resp;
    try {
      resp = await client.messages.create({ model, max_tokens: 1500, ...quickAnswerParams(model), system, tools, messages });
    } catch (e) {
      console.error('[secretary] model call failed:', e.message);
      // The provider refused the request itself, and the tool search / web search were
      // part of it: the office must not go down with them — once more with our own
      // tools only, all of them loaded.
      if (e?.status === 400 && !plainTools) {
        // The turn starts over: what was said so far may refer to the tool search,
        // which the retry does not send, and the rules must not mention it either.
        console.error('[secretary] request refused with the tool search — this turn runs with every tool loaded (costlier). If this repeats on every message, set SECRETARY_TOOL_SEARCH=0.');
        plainTools = true; tools = TOOLS; system = systemFor(true);
        messages = [...opening]; ctx.proposals = []; ctx.calls = []; ctx.failedCalls = 0; ctx.usedWeb = false; replies = []; pauses = 0;
        round = -1;
        continue;
      }
      return plain(replies.length ? replies.join('\n') : 'המזכירה לא זמינה כרגע, נסו שוב בעוד רגע');
    }
    logUsage({ admin: ctx.admin, source, text: clean, model, usage: resp.usage });
    // After a web search the answer arrives as several text blocks (one per cited
    // passage) that read as ONE text: they are joined as written, and what was said
    // before the last search result is narration.
    const lastSearch = resp.content.map((b) => b.type).lastIndexOf('web_search_tool_result');
    const texts = lastSearch >= 0
      ? [resp.content.slice(lastSearch + 1).filter((b) => b.type === 'text').map((b) => b.text).join('').trim()].filter(Boolean)
      : resp.content.filter((b) => b.type === 'text' && b.text.trim()).map((b) => b.text.trim());
    if (texts.length) replies = texts;
    // The provider paused a long search turn: the same request with its answer so far resumes it.
    if (resp.stop_reason === 'pause_turn' && pauses < 3) { pauses += 1; messages.push({ role: 'assistant', content: resp.content }); continue; }
    if (resp.content.some((b) => b.type === 'server_tool_use' && b.name === 'web_search')) ctx.usedWeb = true;
    const calls = resp.content.filter((b) => b.type === 'tool_use');
    if (resp.stop_reason !== 'tool_use' || !calls.length) break;
    messages.push({ role: 'assistant', content: resp.content });
    const results = [];
    for (const c of calls) {
      try {
        const out = await runTool(c.name, c.input || {}, ctx);
        ctx.calls.push({ name: c.name, input: c.input || {} }); // only what actually ran
        console.log(`[secretary] ${admin.id} ${c.name}${dryRun ? ' (dry run)' : ''} ${JSON.stringify(c.input).slice(0, 200)}`);
        onTool?.(c.name, c.input, out, { dryRun });
        results.push({ type: 'tool_result', tool_use_id: c.id, content: clip(out) });
      } catch (e) {
        console.error(`[secretary] ${c.name} failed:`, e.message);
        ctx.failedCalls = (ctx.failedCalls || 0) + 1;
        results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify({ error: e.message }), is_error: true });
      }
    }
    messages.push({ role: 'user', content: results });
    if (round === MAX_TOOL_ROUNDS) replies.push('(עצרתי אחרי הרבה צעדים — אם משהו לא הושלם, כתבו שוב)');
  }
  const answer = toWhatsApp(replies.join('\n'));
  // What this turn teaches the shortcut base: one read tool with fixed arguments is a
  // plan worth remembering for these words (a dry run teaches nothing).
  if (useShortcuts && !ctx.usedWeb) learnFromTurn({ text: clean, calls: ctx.calls, failed: ctx.failedCalls, proposed: ctx.proposals.length > 0, findTool, isRead });
  if (!ctx.proposals.length) return { text: answer || 'בוצע.', proposed: false, proposals: [] };
  // The read-back is generated from the recorded calls, not by the model: the
  // admin approves exactly what will run. The model's own line is context.
  const proposals = ctx.proposals.map(({ name, input }) => ({ name, input }));
  const lookup = await lookupNames(proposals);
  const lines = proposals.map((p) => `• ${describeProposal(p.name, p.input, lookup, proposals)}`);
  const context = answer.replace(/(^|\n)\s*\*?לאשר\s*[?؟]\*?\s*$/, '').trim();
  return { text: [context, ...lines, 'לאשר?'].filter(Boolean).join('\n'), proposed: true, proposals };
}

// Names for the ids a read-back mentions (an order for lead #12 reads "הזמנה לדוד כהן").
async function lookupNames(proposals) {
  const leadIds = []; const orderIds = []; const userIds = [];
  for (const { name, input } of proposals) {
    if (['create_order', 'update_lead'].includes(name) && input?.lead_id > 0) leadIds.push(Number(input.lead_id));
    if (['add_payment', 'update_order'].includes(name) && input?.order_id > 0) orderIds.push(Number(input.order_id));
    if (name === 'add_device' && input?.user_id > 0) userIds.push(Number(input.user_id));
  }
  const users = userIds.length ? await query(`SELECT id, full_name FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`, userIds) : [];
  const leads = leadIds.length ? await query(`SELECT id, name FROM crm_leads WHERE id IN (${leadIds.map(() => '?').join(',')})`, leadIds) : [];
  const orders = orderIds.length ? await query(`SELECT o.id, CONCAT(l.name, ' — ', o.description) AS d FROM crm_orders o JOIN crm_leads l ON l.id = o.lead_id WHERE o.id IN (${orderIds.map(() => '?').join(',')})`, orderIds) : [];
  return { leads: Object.fromEntries(leads.map((l) => [l.id, l.name])), orders: Object.fromEntries(orders.map((o) => [o.id, o.d])), users: Object.fromEntries(users.map((x) => [x.id, x.full_name])) };
}

// The admin's yes: the recorded proposals run in order, exactly as recorded,
// placeholders replaced by the ids just created. Each line reports its own
// outcome; a step whose prerequisite failed is skipped. No model involved.
export async function executeProposals({ admin, phone, userId = null, proposals, source = 'whatsapp', dryRun = false }) {
  assertAdminLive(admin, await adminByPhone(phone));
  if (await isLockedDown()) return LOCKED_MSG;
  const ctx = { admin: { ...admin, phone }, actor: `admin:${admin.id}`, who: { type: 'admin', id: admin.id }, userId, phone, source, dryRun };
  const created = []; const lines = []; const failed = new Set();
  for (let i = 0; i < proposals.length; i++) {
    const { name, input } = proposals[i];
    if (READ_TOOLS.has(name)) continue;
    const dependsOnFailed = Object.values(input || {}).some((v) => Number.isInteger(v) && v < 0 && failed.has(-v - 1));
    if (dependsOnFailed) { lines.push(`⏭ לא בוצע (תלוי בפעולה שנכשלה): ${describeProposal(name, input, {}, proposals)}`); failed.add(i); continue; }
    try {
      const out = await runWrite(name, substituteIds(input, created), ctx);
      created[i] = DRY_IDS[name] ? out[DRY_IDS[name]] : null;
      console.log(`[secretary] ${admin.id} ran ${name}${dryRun ? ' (dry run)' : ''} ${JSON.stringify(input).slice(0, 200)}`);
      lines.push(describeResult(name, input, out));
    } catch (e) {
      console.error(`[secretary] ${name} failed:`, e.message);
      failed.add(i);
      lines.push(`⚠️ לא בוצע — ${describeProposal(name, input, {}, proposals)}: ${e.message}`);
    }
  }
  return lines.join('\n') || 'לא היה מה לבצע.';
}

export const SECRETARY_HELP = `אני המזכירה של המשרד. כתבו או הקליטו חופשי, למשל:
• ליד דוד כהן 0501234567 ירושלים, מעוניין ב-4 ערוצים
• משה כהן הזמין 4 בקרים ב-6000
• דוד כהן שילם 500 בביט
• הוצאה 300 דלק · הכנסה 1200 התקנה אצל לוי
• חשבונית ספק: שלחו את קובץ ה-PDF, או תמונה עם המילה "חשבונית" בכיתוב
• תזכיר לי מחר להתקשר ללוי
• מה פתוח? · סיכום החודש · מה המצב עם כהן? · פניות חדשות
• תענה לפנייה 12: המכשיר יגיע מחר
• לקוח חדש יוסי לוי 0521234567
• תשייך ליוסי לוי מכשיר 80F3DAC7DEEC
${OFFICE_HELP}
${PERSONAL_HELP}`;
