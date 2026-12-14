// The secretary's shortcut base (2026-12-14, migration 116): a question the admin
// asks again is answered without the full model call.
//
// What is remembered is never an ANSWER — the office's data changes by the minute —
// but the PLAN: "these words mean: run this one read tool with these fixed
// arguments". The next time the same words arrive, the tool is run fresh (no
// model), and a small, cheap model only puts the fresh result into words. The
// full secretary — 11,000 tokens of rules and tools on the large model — is
// skipped: about ₪0.30 for a first message of the hour becomes a fraction of an
// agora.
//
// What may be learned, so that a shortcut can never be wrong in a way that matters:
//   • only a turn in which the model called exactly ONE tool, and it was a read —
//     nothing that changes anything is ever replayed;
//   • only arguments that mean the same tomorrow: none, a yes/no, one of the
//     tool's own listed choices, or a plain count ("limit", "hours"). A name, an
//     id, a date or free search words depend on the moment and the conversation;
//   • only after the same words led to the same plan TWICE (so "ומה עם השני?",
//     which means something else each time, never settles), and never if the same
//     words have led to different plans more than once (blocked).
// If anything about a shortcut fails — the tool is gone, it throws, the small
// model does not answer — the message simply takes the normal path.
import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { quickAnswerParams } from './aiPricing.js';

export const SEEN_TO_ACTIVATE = 2;
export const CONFLICTS_TO_BLOCK = 2;
const COUNT_KEYS = new Set(['limit', 'hours']);

// The words as the base keys them: punctuation, emoji, niqqud and extra spaces do
// not make a different question. Pure.
export function normalizeQuery(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[֑-ׇ]/g, '')                 // niqqud and cantillation
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')               // punctuation, symbols, emoji
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
export const KEY_MAX = 200; // secretary_shortcuts.text_norm — a longer question is never cut to fit: it has no shortcut

// Words that lean on what was said before — "ומה עם השני?", "גם אצלו?", "ועכשיו?".
// The same words mean something else in every conversation, so such a message is
// neither learned nor answered from the base. Pure.
const LEANS = /^(ו|אז |גם |ועוד|עוד )|(^| )(זה|זאת|זו|אותו|אותה|אותם|שלו|שלה|שלהם|אצלו|אצלה|אצלם|השני|השנייה|השניה|הקודם|הקודמת|האחרון|האחרונה|הנל|עכשיו|שוב)( |$)/;
export const leansOnContext = (norm) => LEANS.test(String(norm || ''));
// May these words have a shortcut at all? Pure.
export const shortcutable = (norm) => Boolean(norm) && norm.length <= KEY_MAX && norm.length >= 5 && norm.split(' ').length >= 2 && !leansOnContext(norm);

// The admin's "no, that is not what I meant" to the answer just given. Pure.
export const isRejection = (text) => /^(לא[\s,.!]|לא$|לא זה|התכוונתי|טעות|לא נכון|לא את זה)/.test(String(text || '').trim());
// The last shortcut that answered each number (this process only): what a rejection points at.
const lastHit = new Map();
const REJECT_WITHIN_MS = 10 * 60_000;
export async function rejectLastShortcut({ phone, text }) {
  const hit = lastHit.get(phone);
  if (!hit || !isRejection(text)) return false;
  lastHit.delete(phone);
  if (Date.now() - hit.at > REJECT_WITHIN_MS) return false;
  await query('UPDATE secretary_shortcuts SET conflicts = ? WHERE id = ?', [CONFLICTS_TO_BLOCK, hit.id]).catch((e) => console.error('[secretary] shortcut reject failed:', e.message));
  console.log(`[secretary] shortcut #${hit.id} rejected by the admin — blocked`);
  return true;
}

// May this call be remembered as the plan for its question? `tool` is the tool's
// definition, `isRead` says whether it only reads. Pure.
export function replayable(tool, input, isRead) {
  if (!tool || !isRead) return false;
  const props = tool.input_schema?.properties || {};
  for (const [k, v] of Object.entries(input || {})) {
    const p = props[k];
    if (!p) return false;
    if (typeof v === 'boolean') continue;
    if (typeof v === 'string' && Array.isArray(p.enum) && p.enum.includes(v)) continue;
    if (COUNT_KEYS.has(k) && Number.isInteger(v) && v > 0 && v <= 10_000) continue;
    return false;
  }
  return true;
}
// Arguments in one stable spelling, so the same plan compares equal. Pure.
export const planKey = (name, input) => `${name}:${JSON.stringify(Object.fromEntries(Object.entries(input || {}).sort(([a], [b]) => (a < b ? -1 : 1))))}`;

// What one more sighting of a question does to its row. `row` = the stored row or
// null; returns the fields to store. Pure.
export function nextState(row, name, input) {
  const plan = planKey(name, input);
  if (!row) return { tool: name, args: JSON.stringify(input || {}), seen: 1, conflicts: 0 };
  if (planKey(row.tool, typeof row.args === 'string' ? JSON.parse(row.args || '{}') : (row.args || {})) === plan) {
    return { tool: row.tool, args: typeof row.args === 'string' ? row.args : JSON.stringify(row.args || {}), seen: Number(row.seen) + 1, conflicts: Number(row.conflicts) };
  }
  // the same words, another plan: start counting again, and remember the disagreement
  return { tool: name, args: JSON.stringify(input || {}), seen: 1, conflicts: Number(row.conflicts) + 1 };
}
export const isActive = (row) => Boolean(row) && Number(row.seen) >= SEEN_TO_ACTIVATE && Number(row.conflicts) < CONFLICTS_TO_BLOCK;

// After a normal turn: `calls` = every tool the model called in it (in order).
export async function learnFromTurn({ text, calls, failed = 0, proposed, findTool, isRead }) {
  try {
    // exactly one tool ran, it worked, and nothing else was attempted
    if (proposed || failed || !Array.isArray(calls) || calls.length !== 1) return;
    const norm = normalizeQuery(text);
    if (!shortcutable(norm)) return; // "כן", "6000", "ומה עם השני?" are answers and follow-ups, not questions
    const { name, input } = calls[0];
    if (!replayable(findTool(name), input, isRead(name))) return;
    const [row] = await query('SELECT tool, args, seen, conflicts FROM secretary_shortcuts WHERE text_norm = ?', [norm]);
    const s = nextState(row || null, name, input);
    await query(
      `INSERT INTO secretary_shortcuts (text_norm, tool, args, seen, conflicts) VALUES (?,?,?,?,?)
       ON DUPLICATE KEY UPDATE tool = VALUES(tool), args = VALUES(args), seen = VALUES(seen), conflicts = VALUES(conflicts)`,
      [norm, s.tool, s.args, s.seen, s.conflicts]);
  } catch (e) { console.error('[secretary] shortcut learn failed:', e.message); }
}

const PHRASE_RULES = `את/ה המזכיר/ה של משרד זימנא. המנהל שאל שאלה בוואטסאפ, והמערכת כבר שלפה את הנתונים העדכניים (JSON למטה). לענות על השאלה מתוך הנתונים בלבד.
סגנון: עברית בלבד, קצרה וחמה, כמו הודעת וואטסאפ. בלי הקדמות, בלי להסביר מה אתה ובלי לספר מאיפה הנתונים — רק התשובה. עיצוב וואטסאפ בלבד: *מודגש* בכוכבית אחת, רשימה עם •, בלי markdown (בלי **, בלי #, בלי טבלאות). רשימה ארוכה — עד 15 שורות, ולציין כמה יש בסך הכול. סכומים בשקלים עם ₪. תאריכים בצורה DD/MM.
לא להמציא שום נתון שאינו ב-JSON. אם הנתונים ריקים — לומר זאת במשפט אחד. לא להציע פעולות ולא לשאול שאלות המשך.`;

// A remembered question: run its plan and phrase the fresh result. Returns the
// reply text, or null when this message is not a shortcut (or the shortcut failed).
export async function tryShortcut({ text, phone = null, findTool, isRead, run, logUsage = null, phrase = phraseResult }) {
  try {
    const norm = normalizeQuery(text);
    if (!shortcutable(norm)) return null;
    const [row] = await query('SELECT id, tool, args, seen, conflicts FROM secretary_shortcuts WHERE text_norm = ?', [norm]);
    if (!isActive(row)) return null;
    const input = typeof row.args === 'string' ? JSON.parse(row.args || '{}') : (row.args || {});
    // the tools may have changed since it was learned
    if (!replayable(findTool(row.tool), input, isRead(row.tool))) return null;
    const data = await run(row.tool, input);
    const reply = await phrase({ question: text, tool: row.tool, data, logUsage });
    if (!reply) return null;
    query('UPDATE secretary_shortcuts SET hits = hits + 1, last_used_at = UTC_TIMESTAMP() WHERE id = ?', [row.id]).catch(() => {});
    if (phone) lastHit.set(phone, { id: row.id, at: Date.now() });
    console.log(`[secretary] shortcut #${row.id} → ${row.tool} ${JSON.stringify(input)}`);
    return reply;
  } catch (e) {
    console.error('[secretary] shortcut failed, taking the normal path:', e.message);
    return null;
  }
}

async function phraseResult({ question, tool, data, logUsage }) {
  if (!env.anthropic.apiKey) return null;
  const model = env.secretaryMail.shortcutModel;
  const json = JSON.stringify(data, (k, v) => (v instanceof Date ? v.toISOString().slice(0, 16).replace('T', ' ') : v));
  const client = new Anthropic({ apiKey: env.anthropic.apiKey });
  const resp = await client.messages.create({
    model, max_tokens: 900, ...quickAnswerParams(model), system: PHRASE_RULES,
    messages: [{ role: 'user', content: `השאלה: ${String(question).slice(0, 500)}\n\nהנתונים (מהכלי ${tool}):\n${json.length > 12_000 ? `${json.slice(0, 12_000)}…(קוצר)` : json}` }],
  });
  logUsage?.(model, resp.usage);
  if (resp.stop_reason !== 'end_turn') return null; // cut short or declined: the full secretary answers instead
  const out = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  return out || null;
}
