// Pure helpers for the WhatsApp webhook — no I/O, so they are unit-tested
// (test/whatsapp-parse.test.js) without a Meta account.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIvrChoice } from '../services/ivrCode.js';

// Meta signs every webhook body: X-Hub-Signature-256: sha256=<hex HMAC of the
// RAW bytes with the app secret>. Constant-time compare, length-checked first
// (timingSafeEqual throws on unequal lengths).
export function signatureValid(rawBody, header, appSecret) {
  if (!appSecret || !header || typeof header !== 'string') return false;
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Flatten a webhook payload into the inbound messages we act on. Delivery
// receipts (value.statuses) and media we don't handle are skipped; an
// unsupported type still yields an entry (text=null) so the bot can say so.
// Returns [{ waId, from, name, type, text, buttonId, timestamp }].
export function extractInbound(payload) {
  const out = [];
  if (!payload || payload.object !== 'whatsapp_business_account') return out;
  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const v = change?.value;
      if (!v || change.field !== 'messages') continue;
      const names = new Map((v.contacts || []).map((c) => [c.wa_id, c.profile?.name || null]));
      for (const m of v.messages || []) {
        if (!m?.id || !m.from) continue;
        let text = null;
        let buttonId = null;
        if (m.type === 'text') text = m.text?.body ?? null;
        else if (m.type === 'interactive' && m.interactive?.type === 'button_reply') {
          buttonId = m.interactive.button_reply?.id ?? null;
          text = m.interactive.button_reply?.title ?? null;
        } else if (m.type === 'button') {
          buttonId = m.button?.payload ?? null;
          text = m.button?.text ?? null;
        }
        const entry = {
          waId: m.id, from: m.from, name: names.get(m.from) || null,
          type: m.type, text: text == null ? null : String(text), buttonId,
          timestamp: m.timestamp ? Number(m.timestamp) : null,
        };
        // A voice note (type audio, voice: true) or any audio: the media id the
        // bot downloads and transcribes (stt.js). Other media stays text-less.
        if (m.type === 'audio' && m.audio?.id) entry.media = { id: String(m.audio.id), mime: m.audio.mime_type || 'audio/ogg', voice: Boolean(m.audio.voice) };
        // A photo: its caption is the text; the picture itself is read only for an
        // admin (a device label → its MAC, whatsapp/vision.js).
        if (m.type === 'image' && m.image?.id) {
          entry.media = { id: String(m.image.id), mime: m.image.mime_type || 'image/jpeg', image: true };
          const caption = String(m.image.caption ?? '').trim();
          if (caption) entry.text = caption;
        }
        // A file (PDF …): its caption is the text. Only an admin's is ever read — as a
        // supplier invoice (whatsapp/bot.js → services/supplierInvoices.js).
        if (m.type === 'document' && m.document?.id) {
          entry.media = { id: String(m.document.id), mime: m.document.mime_type || 'application/octet-stream', document: true, filename: m.document.filename ? String(m.document.filename).slice(0, 160) : null };
          const caption = String(m.document.caption ?? '').trim();
          if (caption) entry.text = caption;
        }
        out.push(entry);
      }
    }
  }
  return out;
}

// Typed confirmations, for people who answer in words instead of tapping the
// button. Returns 'yes' | 'no' | null.
const YES = new Set(['כן', 'אישור', 'מאשר', 'מאשרת', 'אשר', 'בצע', 'ok', 'אוקי', 'אוקיי', 'יאללה', 'בסדר', '1', 'yes', 'y', '👍']);
const NO = new Set(['לא', 'ביטול', 'בטל', 'לבטל', 'עצור', 'cancel', '2', 'no', 'n', '👎']);
export function confirmWord(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!,]+$/g, '');
  if (YES.has(t)) return 'yes';
  if (NO.has(t)) return 'no';
  return null;
}

// Every MAC in a piece of text, as the system keys it (12 hex, lower case), in order,
// without repeats: "80:F3:DA:C7:DE:EC", "80-f3-…", "80F3DAC7DEEC", or the tail of an id
// like "shellypro4pm-80f3dac7deec". A run of hex longer than 12 is not a MAC. Pure.
export function macsIn(text) {
  const out = [];
  const add = (m) => { const v = m.toLowerCase().replace(/[^0-9a-f]/g, ''); if (v.length === 12 && !/^0{12}$/.test(v) && !out.includes(v)) out.push(v); };
  const s = String(text ?? '');
  // Pairs joined by ONE separator throughout; never glued to a letter or digit on either
  // side ("MAC:80:F3:…" must not read as "AC:80:F3:…"), never the start of a longer code.
  for (const m of s.matchAll(/(?<![0-9A-Za-z])(?<!(?<![0-9A-Za-z])[0-9A-Fa-f]{2}[:\-.])[0-9A-Fa-f]{2}([:\-.])(?:[0-9A-Fa-f]{2}\1){4}[0-9A-Fa-f]{2}(?!\1?[0-9A-Za-z])/g)) add(m[0]);
  for (const m of s.matchAll(/(?<![0-9A-Za-z])[0-9A-Fa-f]{12}(?![0-9A-Za-z])/g)) add(m[0]);
  return out;
}

// Greetings / help requests get the capabilities message instead of a model call.
// "ברוך הבא לזימנא" is the opening line WhatsApp shows in an empty chat (ice breaker);
// tapping it sends it as the customer's first message.
const GREET = /^(ברוך הבא לזימנא|ברוכים הבאים לזימנא|היי|הי|שלום|הלו|אהלן|בוקר טוב|ערב טוב|לילה טוב|עזרה|תפריט|help|hi|hello|hey|start|התחל)[\s!.?]*$/i;
export const isGreeting = (text) => GREET.test(String(text || '').trim());

// "מצב" / "סטטוס" → relay status list (no model call).
const STATUS = /^(מצב|סטטוס|סטאטוס|מה המצב|מה מצב|status)[\s?!.]*$/i;
export const isStatusRequest = (text) => STATUS.test(String(text || '').trim());

// Questions go to the support bot first; everything else is tried as a command.
// Hebrew interrogatives or a trailing question mark — cheap and good enough:
// a miss just costs one extra model call on the other path.
const QUESTION = /^(למה|מדוע|איך|כיצד|מה |מהו|מהי|האם|כמה|מתי|איפה|היכן|מי |אפשר|יש לי בעיה|לא עובד|לא מצליח)/;
export const looksLikeQuestion = (text) => {
  const t = String(text || '').trim();
  return t.endsWith('?') || QUESTION.test(t);
};

// A bare digit (1–2 digits) is a MENU choice — the numbered menu comes back under
// every result — so it is never read as a stray "yes"/"no" after a confirmation
// has already expired. Inside a live confirmation the typed 1 / 2 still count
// (confirmWord), because that branch runs first.
export const isBareDigit = (t) => isIvrChoice(t);

// Dev forwarding (router.js): a webhook delivery goes to the dev server only when
// it carries messages and EVERY one of them is from a phone on the test list — the
// signature covers the whole delivery, so it cannot be split. `phones` is a Set of
// normalized numbers; `normalize` turns a sender into that form. Pure.
export function allFromTestPhones(msgs, phones, normalize = (p) => p) {
  return Array.isArray(msgs) && msgs.length > 0 && phones instanceof Set && phones.size > 0
    && msgs.every((m) => phones.has(normalize(m?.from)));
}
// The dev server's webhook address from IVR_DEV_FORWARD_URL (an origin, or a full
// URL that contains /ivr): '' when there is none. Pure.
export function devWebhookUrl(forwardUrl) {
  const base = String(forwardUrl || '').trim().replace(/\/ivr(\/.*)?$/, '').replace(/\/+$/, '');
  return /^https?:\/\/[^/]+/.test(base) ? `${base}/whatsapp/webhook` : '';
}

// A text longer than one WhatsApp message (4096 characters) → parts that each
// fit, cut between lines; a single line longer than a part is cut inside. Nothing
// is dropped: the parts joined back give the text. Pure.
export function splitLong(text, max = 3500) {
  const parts = [];
  let cur = '';
  for (const line of String(text ?? '').split('\n')) {
    let rest = line;
    while (rest.length > max) {
      if (cur) { parts.push(cur); cur = ''; }
      parts.push(rest.slice(0, max));
      rest = rest.slice(max);
    }
    if (cur && cur.length + 1 + rest.length > max) { parts.push(cur); cur = rest; } else cur = cur ? `${cur}\n${rest}` : rest;
  }
  if (cur) parts.push(cur);
  return parts;
}
export const strayConfirmWord = (text) => (text != null && !isBareDigit(text) ? confirmWord(text) : null);

// Pure: is this message a supplier invoice being handed in? A file always is; a photo
// only when its caption says so (a photo with no such caption is a device label, read
// for its MAC). Returns 'document' | 'image' | null.
const INVOICE_WORDS = /חשבונית|קבלה|הוצאה|invoice|receipt/i;
export function invoiceMedia(msg) {
  if (msg?.media?.document) return 'document';
  if (msg?.media?.image && INVOICE_WORDS.test(String(msg.text || ''))) return 'image';
  return null;
}

// Pure: the WhatsApp answer after an invoice was stored as a draft.
export function invoiceReply(r, url) {
  const nis = (n) => (n == null ? null : `₪${Number(n).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  const lines = [
    r.supplier_name && `ספק: ${r.supplier_name}`,
    r.invoice_number && `מס׳ חשבונית: ${r.invoice_number}`,
    r.invoice_date && `תאריך: ${r.invoice_date}`,
    r.amount != null && `סכום: ${nis(r.amount)}${r.vat != null ? ` (מתוכו מע״מ ${nis(r.vat)})` : ''}`,
    r.category && `קטגוריה: ${r.category}`,
  ].filter(Boolean);
  if (r.merged) return `📎 הקובץ צורף לחשבונית ${r.id} שכבר קיימת (אותו ספק ואותו מספר חשבונית) — לא נפתחה שורה נוספת.\n${lines.join('\n')}\n\nלבדיקה: ${url}`;
  const head = r.ai_status === 'read' && lines.length ? `📄 החשבונית נשמרה וממתינה לאישור.\n${lines.join('\n')}` : '📄 החשבונית נשמרה, אבל לא הצלחתי לקרוא את הפרטים — צריך למלא אותם ידנית.';
  return `${head}${r.ai_note ? `\n⚠️ ${r.ai_note}` : ''}\n\nלאישור מכאן כתבו: אשר ${r.id}\n(ואם כבר שולמה: אשר ${r.id} מזומן / העברה / אשראי / צ'ק)\nלבדיקה ותיקון: ${url}`;
}

// Pure: "אשר", "אשר 12", "אשר חשבונית 12 העברה" → { id | null, method | null }; anything
// else → null. The method words are the ways an invoice was paid.
const PAID_WORDS = { 'מזומן': 'cash', 'העברה': 'transfer', 'העברה בנקאית': 'transfer', 'אשראי': 'credit', 'כרטיס': 'credit', 'כרטיס אשראי': 'credit', "צ'ק": 'check', 'צק': 'check', 'שיק': 'check', 'אחר': 'other' };
export function invoiceApproveCommand(text) {
  const m = /^(?:אשר|לאשר|מאשר|אישור)(?:\s+(?:את\s+)?(?:ה)?חשבונית)?(?:\s+(\d{1,9}))?(?:\s+(?:שולם\s+|שולמה\s+)?(?:ב)?(.+))?$/.exec(String(text || '').trim().replace(/\s+/g, ' '));
  if (!m) return null;
  const word = m[2] ? m[2].trim().replace(/[.!]+$/, '') : null;
  if (word && !PAID_WORDS[word]) return null; // "אשר את ההזמנה של כהן" is not ours
  return { id: m[1] ? Number(m[1]) : null, method: word ? PAID_WORDS[word] : null };
}
