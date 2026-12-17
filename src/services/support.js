// Support answer-bot: tries to solve a user's free-text question from a fixed
// product knowledge base BEFORE a human gets involved. Claude only writes a
// self-help guide (or declines with can_answer=false) — it never touches the
// account, so a wrong answer costs nothing but a retry. The UI offers "send to
// support" after 3 failed tries or an immediate decline.
//
// Three things keep the per-question cost down (see the admin costs page):
//   1. small talk ("שלום", "תודה") is answered by a fixed line — no API call;
//   2. a question identical to one the bot already answered in the last 30 days
//      gets the same answer back — no API call;
//   3. the knowledge base (the system prompt) is marked for prompt caching, so
//      the model re-reads it at a tenth of the price on every call after the
//      first in a 5-minute window.
// Every question — model, rule or cache — is logged in nlu_usage with its
// answer, which is what the admin "שיחות עם הבוט" tab lists.
import Anthropic from '@anthropic-ai/sdk';
import { query } from '../db/pool.js';
import crypto from 'node:crypto';
import { errors } from '../config/errors.js';
import { env } from '../config/env.js';
import { costUsd, totalInputTokens, quickAnswerParams } from './aiPricing.js';
import { aiAllowed } from './aiBudget.js';
import { smallTalkAnswer, normalizeQuestion } from './supportRules.js';
import { explainChannelState } from './channelStatus.js';

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    can_answer: { type: 'boolean' },
    // Filled only when can_answer=true — a short Hebrew step-by-step guide.
    answer: { type: ['string', 'null'] },
  },
  required: ['can_answer', 'answer'],
};

// Rows land in nlu_usage (the admin costs page and the bot-chats tab) tagged
// kind='support' + source (web/whatsapp). model is the Claude model, or
// 'rules' / 'cache' for the two no-model shortcuts (cost 0).
async function logUsage({ userId, phone, source, text, answer, answered, model, usage, cost, kb = null }) {
  await query(
    "INSERT INTO nlu_usage (user_id, phone, source, kind, text, answer, answered, model, input_tokens, output_tokens, cost_usd, kb_version) VALUES (?,?,?,'support',?,?,?,?,?,?,?,?)",
    [userId ?? null, phone ?? null, source ?? null, text, answer ?? null, answered == null ? null : (answered ? 1 : 0), model,
      usage ? totalInputTokens(usage) : 0, usage?.output_tokens ?? 0, cost ?? 0, kb],
  );
}

const SYSTEM = `אתה נציג תמיכה של זימנא — "בית כשר חכם" (zimna.co.il): מערכת שעון-שבת חכם המפעילה שקעים וממסרים חכמים דרך האתר ודרך מענה קולי בטלפון 04-3131481.

מה יש במערכת (ענה אך ורק על סמך זה):
- מסכי האתר (בתפריט): ראשי, תוכניות, לוח, מוקד השירות, הזמנות, הגדרות. אין מסך בשם "תזמונים" — תזמונים מוגדרים בתוך תוכנית, במסך תוכניות.
- ראשי (המסך הראשי): כל הערוצים ומצבם (דולק / כבוי), הדלקה וכיבוי מיידי בלחיצה, ו"כיבוי בשעה…" לכיבוי אוטומטי מאוחר יותר. אפשר להציג ככרטיסים לפי מכשיר או כרשימה אחת.
- תוכניות: כאן מגדירים את כל התזמונים. "הוסף תוכנית" → שם, בחירת ערוצי התוכנית (אפשר כמה), ואז "הוסף תזמון" לכל פעולה: הדלקה או כיבוי, מסוג שבועי, חד-פעמי, לפי תאריך (עברי או לועזי, כולל טווח וחזרה שנתית) או "שבת וחגים". השעה: שעה קבועה או זמן הלכתי (עלות השחר, זריחה, סוף זמן ק"ש/תפילה, חצות, מנחה, פלג, שקיעה, צאת הכוכבים, צאת שבת ועוד) עם דקות לפני/אחרי. בסוף "שמור תוכנית". לשינוי: עריכת התוכנית. אפשר להוסיף החרגות (ימים שבהם התוכנית לא פועלת), להשבית תוכנית בלי למחוק אותה, או למחוק.
- היסטוריה: אין מסך נפרד — "פעילות אחרונה" (פקודות, תזמונים ושיחות) היא תצוגה בתוך מסך תוכניות.
- הזמנים ההלכתיים מחושבים לפי אזור שנבחר בהגדרות: ירושלים / תל אביב / חיפה / באר שבע.
- לוח: תצוגת חודש/שבוע/יום של כל התזמונים, מצב עברי/לועזי, הוספה ועריכה ישירות מהלוח.
- מוקד השירות: נושאי עזרה מוכנים, שאלה במילים חופשיות, שליחת הודעה לצוות, ו"הפניות שלי" עם התשובות.
- הזמנות: הזמנת מוצרים מהקטלוג, ותשלום בכרטיס אשראי באתר (בדף מאובטח של קארדקום, אפשר בתשלומים; החשבונית נשלחת באימייל אחרי התשלום) או מול נציג זימנא (ההזמנה נרשמת ונציג יוצר קשר להסדרת התשלום, 04-3131481). אם האפשרות "כרטיס אשראי" אינה מוצגת במסך ההזמנות — משלמים מול נציג. ביטול עסקה והחזר כספי מבצע המשרד בלבד. הצעת מחיר ששלח המשרד מופיעה בראש מסך ההזמנות ("הצעות מחיר שממתינות לאישורכם") וגם בקישור שנשלח באימייל או בוואטסאפ; בדף ההצעה אפשר לקרוא אותה, להדפיס או לשמור כ-PDF, ולאשר — אישור פותח הזמנה (לא מתבצע חיוב באישור עצמו). הצעת מחיר חדשה או מחיר מיוחד מבקשים מהמשרד.
- הגדרות: שם (נשמע בברכת הפתיחה בטלפון); כתובות אימייל (הכתובת הראשית היא זהות החשבון ואינה ניתנת לשינוי, אפשר להוסיף כתובות נוספות עם רמת גישה מלאה או צפייה בלבד); מספרי טלפון לזיהוי שיחה (מספר חדש מאומת בשיחה: מחייגים ממנו למערכת והיא מקריאה קוד אימות); הקוד הסודי בן 4 ספרות (מזינים קוד נוכחי וקוד חדש); אזור לחישוב זמנים; תצוגת שעה 12/24; ולכל ערוץ — שם, קוד טלפון, והשבתה.
- התחברות לאתר: רק עם חשבון Google — בכתובת האימייל הראשית של החשבון, או בכתובת שנוספה לו בהגדרות. אין כניסה עם מספר טלפון, קוד באימייל או קוד סודי.
- מענה קולי 04-3131481: לחייג מטלפון הרשום בחשבון. בתפריט הראשי: 1 פקודה קולית חופשית ("תדליק את הסלון בשמונה", "עצור את התוכנית של שבת", "הפעל את תוכנית הפלטה") עם אישור לפני ביצוע; 2 הדלקה מיידית; 3 כיבוי מיידי; 4 תזמונים (שמיעת התזמונים, הוספה, השבתה ומחיקה); 5 מצב נוכחי. עצירת תוכנית משביתה את התזמונים שלה בלי למחוק.
- וואטסאפ 04-3131481: ממספר הרשום בחשבון אפשר לכתוב פקודה חופשית (למשל "כבה את הסלון") ולאשר בלחיצה, לכתוב "מצב" למצב הערוצים, או לשאול שאלה.
- מכשיר מנותק: לבדוק חשמל, אינטרנט/ראוטר, לנתק ולחבר את המכשיר ולהמתין כ-2 דקות. קו אינטרנט מסונן (נטפרי וכדומה) עלול לחסום את החיבור — במקרה כזה צריך לפנות אלינו להחרגה.
- אפליקציית אנדרואיד: זימנא בחנות Google Play.

כללים:
- ענה בעברית, קצר ולעניין, בצעדים שהמשתמש יכול לבצע בעצמו במסכי המערכת.
- אל תמציא מסכים, כפתורים או יכולות שלא ברשימה.
- קבע can_answer=false כשנדרש טיפול אנושי: תקלת חומרה שלא נפתרה בצעדים, שינוי בחשבון שהמשתמש לא יכול לעשות לבד, חיובים ותשלומים, החרגת קו מסונן, או שאלה שאינה קשורה למערכת.`;

// On the phone the answer is READ ALOUD and rendered to speech first — every
// extra sentence is seconds of silence before the caller hears anything, and a
// numbered list is unlistenable. Sent as a second system block, after the cached
// knowledge base, so the cache prefix is the same for every source.
const PHONE_STYLE = `התשובה תוקרא בקול בשיחת טלפון. כתוב אותה כדיבור רציף וטבעי: עד שלושה משפטים קצרים, לכל היותר כ-250 תווים, בלי מספור, בלי רשימות, בלי סוגריים, סימנים או קיצורים. תן רק את הצעד החשוב ביותר, או שניים. אם דרוש הסבר ארוך יותר, הפנה בקצרה למוקד השירות באתר. המתקשר כבר נמצא בשיחה עם המענה הקולי — אל תאמר לו לחייג אליו, ואל תקריא מספרי טלפון.`;

// The written sides (site help, WhatsApp): the answer is read on a screen.
const WRITTEN_STYLE = 'התשובה תיקרא על מסך: כתוב אותה בצעדים ממוספרים וקצרים.';

const REUSE_DAYS = 30;
// Which knowledge an answer was written from: a stored answer is reused only when
// it came from the instructions this server runs now (nlu_usage.kb_version,
// migration 109) — editing them above retires the old answers without anyone
// remembering to. Per side, since the style block differs.
const kbVersion = (spoken) => crypto.createHash('sha1').update(`${SYSTEM}\n${spoken ? PHONE_STYLE : WRITTEN_STYLE}`).digest('hex').slice(0, 12);
// The model must answer while a person waits; the SDK's own default is 10 minutes.
const MODEL_TIMEOUT_MS = 40_000;

// The same question (after whitespace/punctuation normalisation) answered by
// the model within the window → the stored answer. Only positive answers are
// reused: a decline may have been a transient refusal, and the knowledge base
// may have grown since.
// A phone answer is written to be spoken and a written one to be read (numbered
// steps) — each is reused only on its own side.
async function reusableAnswer(clean, { spoken = false } = {}) {
  const key = normalizeQuestion(clean);
  if (key.length < 6) return null;
  const rows = await query(
    `SELECT text, answer FROM nlu_usage
      WHERE kind = 'support' AND answered = 1 AND answer IS NOT NULL
        AND model NOT IN ('rules', 'cache')
        AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
        AND kb_version = ?
        AND (source <=> 'phone') = ?
        AND text LIKE ?
      ORDER BY id DESC LIMIT 20`,
    [REUSE_DAYS, kbVersion(spoken), spoken ? 1 : 0, `%${key.slice(0, 40)}%`],
  );
  const hit = rows.find((r) => normalizeQuestion(r.text) === key);
  return hit ? hit.answer : null;
}

// Returns { can_answer, answer }. Missing API key degrades to can_answer=false —
// the UI then goes straight to "send us a message" instead of erroring.
// source: 'web' (site help wizard) or 'whatsapp' (bot) — labels the usage row;
// phone: the WhatsApp sender (unknown numbers have no userId — the admin
// bot-chats tab links their ticket by phone).
export async function answerSupportQuestion({ userId, text, source = 'web', phone = null }) {
  const clean = String(text || '').trim();
  if (!clean) throw errors.validation('לא הוזן טקסט');
  if (clean.length > 1000) throw errors.validation('השאלה ארוכה מדי (עד 1000 תווים)');

  const log = (fields) => logUsage({ userId, phone, source, text: clean, ...fields })
    .catch((e) => console.error('nlu_usage log failed:', e.message));

  // 1. Small talk — a fixed line, no model.
  const rule = smallTalkAnswer(clean);
  if (rule) {
    log({ answer: rule.answer, answered: true, model: 'rules' });
    return { can_answer: true, answer: rule.answer };
  }

  // 1b. "למה הערוץ כבוי/דלוק?" — answered from the caller's OWN channel history
  // (scoped to their userId), not the model. Only for a signed-in caller; a guest
  // (no userId) has no data to read, so it falls through to the knowledge base.
  if (userId) {
    const why = await explainChannelState({ userId, text: clean }).catch((e) => {
      console.error('channel explain failed:', e.message);
      return null;
    });
    if (why) {
      log({ answer: why, answered: true, model: 'rules' });
      return { can_answer: true, answer: why };
    }
  }

  if (!env.anthropic.apiKey) return { can_answer: false, answer: null };
  if (!(await aiAllowed({ userId, kind: 'support' }))) return { can_answer: false, answer: null };

  // 2. Repeated question — the answer the model already gave.
  const spoken = source === 'phone';
  const reused = await reusableAnswer(clean, { spoken }).catch(() => null);
  if (reused) {
    log({ answer: reused, answered: true, model: 'cache' });
    return { can_answer: true, answer: reused };
  }

  // 3. The model. The knowledge base is a stable prefix above the caching
  // minimum, so it is served from cache on every call after the first in a
  // 5-minute window; the question itself is the only uncached part.
  const model = env.anthropic.supportModel;
  const client = new Anthropic({ apiKey: env.anthropic.apiKey });
  const response = await client.messages.create({
    model,
    max_tokens: 1024,
    ...quickAnswerParams(model),
    output_config: { ...(quickAnswerParams(model).output_config || {}), format: { type: 'json_schema', schema: SCHEMA } },
    system: [
      { type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: spoken ? PHONE_STYLE : WRITTEN_STYLE },
    ],
    messages: [{ role: 'user', content: clean }],
  }, { timeout: MODEL_TIMEOUT_MS, maxRetries: 1 });

  let result = { can_answer: false, answer: null };
  if (response.stop_reason !== 'refusal') {
    try {
      const parsed = JSON.parse(response.content.find((b) => b.type === 'text').text);
      const answer = parsed.can_answer && parsed.answer ? String(parsed.answer) : null;
      result = { can_answer: Boolean(answer), answer };
    } catch { /* malformed JSON → decline */ }
  }
  log({ answer: result.answer, answered: result.can_answer, model, usage: response.usage, cost: costUsd(model, response.usage), kb: kbVersion(spoken) });
  return result;
}
