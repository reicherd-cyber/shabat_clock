// Supplier invoices (חשבוניות ספקים) — the invoices the company receives.
// One way in: the office uploads the file here. It is read by Claude (supplier, number,
// date, amounts, a suggested category), checked and approved by a person, and from
// then on it exists in three places that agree: this table with the file itself, the
// finance ledger (an expense entry), and SUMIT (an expense with the file attached —
// when this server issues its documents with Sumit, and the invoice says how it was paid).
//
// Sending to Sumit follows the same rule as the income documents (services/invoicing.js):
// the row is claimed first ('issuing'); a refusal releases it as 'failed' (nothing
// exists there); no clean answer leaves it 'issuing' — the expense MAY exist — and the
// next attempt asks Sumit for it before sending again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { query, withNamedLock } from '../db/pool.js';
import { env } from '../config/env.js';
import { errors, ApiError } from '../config/errors.js';
import { invoiceProvider } from './invoiceProvider.js';
import { sumitConfigured, sumitExpense, SUMIT_EXPENSE_METHODS } from './sumit.js';
import { quickAnswerParams } from './aiPricing.js';

const DIR = fileURLToPath(new URL('../../data/supplier-invoices/', import.meta.url));
const MAX_BYTES = 10 * 1024 * 1024;
export const PAID_METHODS = SUMIT_EXPENSE_METHODS;
// The categories offered first; the office may type any other.
export const CATEGORIES = ['קניית סחורה', 'ציוד ומכשירים', 'תקשורת וטלפון', 'תוכנה ושירותי ענן', 'פרסום ושיווק', 'משלוחים', 'רכב ודלק', 'שירותים מקצועיים', 'משרד', 'עמלות ובנקים', 'הוצאות כלליות'];

const round2 = (n) => Math.round(Number(n) * 100) / 100;
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// Pure: what kind of file this is, from its first bytes (never from its name).
export function sniffFile(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return { ext: 'pdf', mime: 'application/pdf' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

// Pure: a display name for the stored file — no path parts, no control characters.
export function safeName(name, ext) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '').trim().slice(0, 150);
  return base || `invoice.${ext}`;
}

// Pure: the fields the office may set, validated. `partial` = only what was sent.
export function cleanFields(b = {}, partial = true) {
  const out = {};
  const has = (k) => (partial ? b[k] !== undefined : true);
  const str = (v, max) => String(v ?? '').trim().slice(0, max) || null;
  if (has('supplier_name')) out.supplier_name = str(b.supplier_name, 100);
  if (has('supplier_tax_id')) out.supplier_tax_id = String(b.supplier_tax_id ?? '').replace(/\D/g, '').slice(0, 9) || null;
  if (has('invoice_number')) out.invoice_number = str(b.invoice_number, 40);
  if (has('invoice_date')) {
    if (b.invoice_date && !isDate(b.invoice_date)) throw errors.validation('תאריך החשבונית אינו תקין');
    out.invoice_date = b.invoice_date || null;
  }
  for (const k of ['amount', 'vat']) {
    if (!has(k)) continue;
    if (b[k] === null || b[k] === '' || b[k] === undefined) { out[k] = null; continue; }
    const n = Number(b[k]);
    if (!Number.isFinite(n) || n < 0 || n > 9999999) throw errors.validation(k === 'amount' ? 'סכום לא תקין' : 'סכום המע"מ אינו תקין');
    out[k] = round2(n);
  }
  if (has('category')) out.category = str(b.category, 60);
  if (has('note')) out.note = str(b.note, 255);
  if (has('paid_method')) {
    if (b.paid_method && !PAID_METHODS[b.paid_method]) throw errors.validation('אמצעי התשלום אינו תקין');
    out.paid_method = b.paid_method || null;
  }
  if (has('recurring_id')) {
    const n = b.recurring_id === null || b.recurring_id === '' || b.recurring_id === undefined ? null : Number(b.recurring_id);
    if (n !== null && (!Number.isInteger(n) || n <= 0)) throw errors.validation('ההוצאה הקבועה אינה תקינה');
    out.recurring_id = n;
  }
  if (has('paid_on')) {
    if (b.paid_on && !isDate(b.paid_on)) throw errors.validation('תאריך התשלום אינו תקין');
    out.paid_on = b.paid_on || null;
  }
  return out;
}

// ── the same invoice twice ────────────────────────────────────────────────────
// A supplier is known by its ח.פ. when there is one, else by its name (case, spacing
// and punctuation aside). Pure.
export function supplierKey(r) {
  const tid = String(r?.supplier_tax_id || '').replace(/\D/g, '');
  if (tid) return `t:${tid}`;
  const name = String(r?.supplier_name || '').toLowerCase().replace(/[.,'"״׳\-_/()]/g, ' ').replace(/\s+/g, ' ').trim();
  return name ? `n:${name}` : null;
}
const numKey = (r) => String(r?.invoice_number || '').trim().toLowerCase() || null;
const sameMoney = (a, b) => a == null || b == null || Math.abs(Number(a) - Number(b)) < 0.005;

// Pure: are these two rows the SAME invoice — to the point that a second file of it
// (its receipt, a second scan) belongs on the first row? Same supplier, same invoice
// number, and amounts that do not contradict each other.
export function sameInvoice(a, b) {
  const k = supplierKey(a);
  return Boolean(k && k === supplierKey(b) && numKey(a) && numKey(a) === numKey(b) && sameMoney(a.amount, b.amount));
}
// Pure: do they LOOK like the same expense without being certain — worth a warning,
// not a merge? Same supplier and number but different amounts; or, with no number on
// either, same supplier, amount and date.
export function looksDuplicate(a, b) {
  const k = supplierKey(a);
  if (!k || k !== supplierKey(b)) return false;
  if (numKey(a) && numKey(b)) return numKey(a) === numKey(b);
  if (numKey(a) || numKey(b)) return false;
  return a.amount != null && b.amount != null && sameMoney(a.amount, b.amount) && Boolean(a.invoice_date) && a.invoice_date === b.invoice_date;
}
// Pure: id → ids of the other rows it may duplicate.
export function duplicateMap(rows) {
  const out = new Map();
  const list = (rows || []).filter((r) => supplierKey(r));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (!looksDuplicate(list[i], list[j])) continue;
      out.set(list[i].id, [...(out.get(list[i].id) || []), list[j].id]);
      out.set(list[j].id, [...(out.get(list[j].id) || []), list[i].id]);
    }
  }
  return out;
}

// Pure: what is still missing before an invoice can be approved.
export function missingForApproval(r) {
  const miss = [];
  if (!r.supplier_name) miss.push('שם הספק');
  if (!r.invoice_date) miss.push('תאריך החשבונית');
  if (!(Number(r.amount) > 0)) miss.push('סכום');
  if (!r.category) miss.push('קטגוריה');
  if (r.vat != null && Number(r.vat) > Number(r.amount)) miss.push('מע"מ קטן מהסכום');
  return miss;
}

const COLS = `id, status, supplier_name, supplier_tax_id, invoice_number, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date,
  amount, vat, category, note, paid_method, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, file_name, file_ext, file_mime, file_size,
  recurring_id, ai_status, ai_note, sumit_status, sumit_doc_id, sumit_mode, sumit_error, sumit_at, finance_entry_id, approved_at, approved_by,
  created_at, created_by, updated_at, deleted_at,
  (SELECT COUNT(*) FROM supplier_invoice_files f WHERE f.invoice_id = supplier_invoices.id) AS extra_files`;
const filePath = (r) => path.join(DIR, `${Number(r.id)}.${r.file_ext}`);
const extraPath = (invoiceId, f) => path.join(DIR, `${Number(invoiceId)}-${Number(f.id)}.${f.file_ext}`);
const extraFiles = (invoiceId) => query('SELECT id, file_name, file_ext, file_mime, file_size FROM supplier_invoice_files WHERE invoice_id = ? ORDER BY id', [Number(invoiceId)]);

export async function getInvoice(id) {
  const [r] = await query(`SELECT ${COLS} FROM supplier_invoices WHERE id = ?`, [Number(id)]);
  if (!r) throw errors.notFound();
  // Every file of the invoice: 0 = the first one (on the row itself), then the attached ones.
  r.files = [{ id: 0, name: r.file_name, mime: r.file_mime, size: r.file_size }, ...(await extraFiles(r.id)).map((f) => ({ id: Number(f.id), name: f.file_name, mime: f.file_mime, size: f.file_size }))];
  return r;
}

// The list, with every filter the page has. Deleted rows only when asked for.
export async function listInvoices({ from, to, status, sumit, paid, category, q, deleted } = {}) {
  const cond = [deleted ? 'deleted_at IS NOT NULL' : 'deleted_at IS NULL'];
  const params = [];
  if (isDate(from)) { cond.push('COALESCE(invoice_date, DATE(created_at)) >= ?'); params.push(from); }
  if (isDate(to)) { cond.push('COALESCE(invoice_date, DATE(created_at)) <= ?'); params.push(to); }
  if (['draft', 'approved'].includes(status)) { cond.push('status = ?'); params.push(status); }
  if (['none', 'issuing', 'sent', 'failed'].includes(sumit)) { cond.push('sumit_status = ?'); params.push(sumit); }
  if (paid === 'yes') cond.push('paid_method IS NOT NULL');
  if (paid === 'no') cond.push('paid_method IS NULL');
  if (category) { cond.push('category = ?'); params.push(String(category).slice(0, 60)); }
  const needle = String(q || '').trim().slice(0, 60);
  if (needle) { cond.push('(supplier_name LIKE ? OR invoice_number LIKE ? OR supplier_tax_id LIKE ? OR note LIKE ?)'); params.push(...Array(4).fill(`%${needle}%`)); }
  const rows = await query(`SELECT ${COLS} FROM supplier_invoices WHERE ${cond.join(' AND ')} ORDER BY COALESCE(invoice_date, DATE(created_at)) DESC, id DESC LIMIT 1000`, params);
  const cats = await query('SELECT DISTINCT category FROM supplier_invoices WHERE deleted_at IS NULL AND category IS NOT NULL ORDER BY category');
  const [drafts] = await query("SELECT COUNT(*) AS n FROM supplier_invoices WHERE deleted_at IS NULL AND status = 'draft'");
  // Possible duplicates are looked for among ALL live rows, whatever the filter shows.
  const live = await query("SELECT id, supplier_name, supplier_tax_id, invoice_number, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date, amount FROM supplier_invoices WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 5000");
  const dups = duplicateMap(live);
  for (const r of rows) r.dup_ids = r.deleted_at ? [] : (dups.get(r.id) || []);
  return {
    rows, drafts: Number(drafts?.n) || 0,
    categories: [...new Set([...CATEGORIES, ...cats.map((c) => c.category)])],
    methods: PAID_METHODS,
    recurring: await query("SELECT id, title, amount, recurrence FROM finance_entries WHERE kind = 'expense' AND recurrence <> 'once' AND deleted_at IS NULL ORDER BY title"),
    sumit: { on: invoiceProvider() === 'sumit', configured: sumitConfigured() },
  };
}

export function readInvoiceFile(r) {
  try { return fs.readFileSync(filePath(r)); } catch { throw errors.notFound('FILE_MISSING', 'קובץ החשבונית לא נמצא בשרת'); }
}
// One file of an invoice by its number in r.files (0 = the first). Returns { bytes, name, mime }.
export async function readInvoiceFileNo(r, fileId = 0) {
  if (!Number(fileId)) return { bytes: readInvoiceFile(r), name: r.file_name, mime: r.file_mime };
  const [f] = await query('SELECT id, file_name, file_ext, file_mime FROM supplier_invoice_files WHERE id = ? AND invoice_id = ?', [Number(fileId), r.id]);
  if (!f) throw errors.notFound();
  try { return { bytes: fs.readFileSync(extraPath(r.id, f)), name: f.file_name, mime: f.file_mime }; } catch { throw errors.notFound('FILE_MISSING', 'הקובץ לא נמצא בשרת'); }
}

// ── reading the invoice with Claude ───────────────────────────────────────────
const SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['is_invoice', 'supplier_name', 'supplier_tax_id', 'invoice_number', 'invoice_date', 'amount', 'vat', 'category', 'paid_method', 'remark'],
  properties: {
    is_invoice: { type: 'boolean' },
    supplier_name: { type: ['string', 'null'] },
    supplier_tax_id: { type: ['string', 'null'] },
    invoice_number: { type: ['string', 'null'] },
    invoice_date: { type: ['string', 'null'] },
    amount: { type: ['number', 'null'] },
    vat: { type: ['number', 'null'] },
    category: { type: ['string', 'null'] },
    paid_method: { anyOf: [{ type: 'string', enum: ['cash', 'transfer', 'credit', 'check', 'other'] }, { type: 'null' }] },
    remark: { type: ['string', 'null'] },
  },
};
const SYSTEM = `אתה קורא חשבונית או קבלה שהתקבלה מספק, עבור הנהלת החשבונות של חברה ישראלית (הקונה). החזר רק את מה שכתוב במסמך — אל תנחש.
- supplier_name: שם העסק שהוציא את המסמך (המוכר), לא הלקוח.
- supplier_tax_id: ח.פ / עוסק מורשה של המוכר, ספרות בלבד. אם לא מופיע — null.
- invoice_number: מספר החשבונית/הקבלה.
- invoice_date: תאריך המסמך בצורה YYYY-MM-DD.
- amount: הסכום הכולל לתשלום כולל מע"מ, בשקלים. אם המסמך במטבע אחר — null וציין זאת ב-remark.
- vat: סכום המע"מ כפי שמופיע במסמך. אם אין מע"מ או שאינו מופיע — null.
- category: הקטגוריה המתאימה ביותר מתוך הרשימה שתינתן.
- paid_method: רק אם המסמך עצמו מעיד שהתשלום בוצע (קבלה, חשבונית מס/קבלה, "שולם ב..."): cash / transfer / credit / check / other. אחרת null.
- is_invoice: false אם זה אינו חשבונית, קבלה או מסמך תשלום.
- remark: משפט קצר בעברית רק אם יש משהו שהמאשר צריך לדעת (לא קריא, מטבע זר, כמה מסמכים בקובץ). אחרת null.`;

// Pure: the model's answer → fields for the row (everything re-validated; a value that
// does not pass is dropped, never stored as read).
export function fieldsFromReading(a) {
  const f = {};
  const put = (k, v) => { try { Object.assign(f, cleanFields({ [k]: v })); } catch { /* an unreadable value is left empty */ } };
  if (!a || typeof a !== 'object') return f;
  put('supplier_name', a.supplier_name); put('supplier_tax_id', a.supplier_tax_id); put('invoice_number', a.invoice_number);
  put('invoice_date', isDate(a.invoice_date) ? a.invoice_date : null);
  put('amount', a.amount); put('vat', a.vat); put('category', a.category); put('paid_method', a.paid_method);
  if (f.vat != null && f.amount != null && f.vat > f.amount) f.vat = null;
  return f;
}

async function readWithClaude(bytes, mime) {
  if (!env.anthropic.apiKey) return { ok: false, note: 'קריאה אוטומטית אינה מוגדרת בשרת — מלאו את הפרטים ידנית' };
  const data = bytes.toString('base64');
  const fileBlock = mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mime, data } }
    : { type: 'image', source: { type: 'base64', media_type: mime, data } };
  const model = env.anthropic.model;
  const client = new Anthropic({ apiKey: env.anthropic.apiKey });
  const extra = quickAnswerParams(model);
  const response = await client.messages.create({
    model, max_tokens: 1024, ...extra,
    output_config: { ...(extra.output_config || {}), format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: `הקטגוריות: ${CATEGORIES.join(' | ')}` }] }],
  }, { timeout: 60_000, maxRetries: 1 });
  const text = (response.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const a = JSON.parse(text);
  return { ok: true, fields: fieldsFromReading(a), note: a.is_invoice === false ? 'נראה שזה אינו חשבונית או קבלה — בדקו את הקובץ' : (String(a.remark || '').trim().slice(0, 250) || null) };
}

// Read (or re-read) a draft's file and fill in what was found. Never throws for a
// reading problem: the office can always type the details.
export async function readInvoice(id, actor = null) {
  const r = await getInvoice(id);
  if (r.status !== 'draft') throw errors.validation('אפשר לקרוא מחדש רק חשבונית שעדיין לא אושרה');
  let out;
  try { out = await readWithClaude(readInvoiceFile(r), r.file_mime); } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error(`[supplier-invoice] reading ${r.id} failed: ${e.message}`);
    out = { ok: false, note: 'הקריאה האוטומטית נכשלה — מלאו את הפרטים ידנית או נסו שוב' };
  }
  const f = out.ok ? out.fields : {};
  const keys = Object.keys(f);
  await query(
    `UPDATE supplier_invoices SET ${keys.map((k) => `${k} = ?`).join(', ')}${keys.length ? ', ' : ''}ai_status = ?, ai_note = ?, updated_at = UTC_TIMESTAMP(), updated_by = ?
      WHERE id = ? AND status = 'draft'`,
    [...keys.map((k) => f[k]), out.ok ? 'read' : 'failed', out.note || null, actor, r.id]);
  return getInvoice(r.id);
}

// ── upload ────────────────────────────────────────────────────────────────────
export async function uploadInvoice({ bytes, name, actor = null, read = true }) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw errors.validation('הקובץ לא התקבל — נסו להעלות שוב');
  if (bytes.length > MAX_BYTES) throw errors.validation('הקובץ גדול מדי (עד 10MB)');
  const kind = sniffFile(bytes);
  if (!kind) throw errors.validation('אפשר להעלות קובץ PDF או תמונה (JPG / PNG / WEBP) בלבד');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const [dup] = await query(
    `SELECT i.id, i.supplier_name, i.invoice_number FROM supplier_invoices i
      WHERE i.deleted_at IS NULL AND (i.file_sha256 = ? OR EXISTS (SELECT 1 FROM supplier_invoice_files f WHERE f.invoice_id = i.id AND f.file_sha256 = ?)) LIMIT 1`, [sha, sha]);
  if (dup) throw new ApiError(409, 'DUPLICATE_FILE', `הקובץ הזה כבר הועלה (${[dup.supplier_name, dup.invoice_number && `חשבונית ${dup.invoice_number}`].filter(Boolean).join(' · ') || `רשומה ${dup.id}`})`);
  const ins = await query(
    'INSERT INTO supplier_invoices (file_name, file_ext, file_mime, file_size, file_sha256, created_by) VALUES (?,?,?,?,?,?)',
    [safeName(name, kind.ext), kind.ext, kind.mime, bytes.length, sha, actor]);
  const id = ins.insertId;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(path.join(DIR, `${id}.${kind.ext}`), bytes);
  } catch (e) {
    await query('DELETE FROM supplier_invoices WHERE id = ?', [id]).catch(() => {});
    throw new Error(`could not store supplier invoice file: ${e.message}`);
  }
  return read ? readAndMerge(id, actor) : getInvoice(id);
}

// A draft that was just read: if it is the SAME invoice as a row that already exists
// (its receipt, or a second copy), its file moves onto that row and the new row goes —
// one purchase stays one expense. An existing DRAFT also takes whatever it was still
// missing from the new reading (typically how it was paid, from the receipt); an
// approved one is not touched. Returns the row to show, with `merged: true` when the
// file was attached to an existing invoice.
export async function mergeIfSame(fresh, actor = null) {
  if (fresh.status !== 'draft' || !supplierKey(fresh) || !fresh.invoice_number) return fresh;
  const others = await query(`SELECT ${COLS} FROM supplier_invoices WHERE deleted_at IS NULL AND id <> ? AND invoice_number = ? ORDER BY id`, [fresh.id, fresh.invoice_number]);
  const into = others.find((o) => sameInvoice(o, fresh));
  if (!into) return fresh;
  const ins = await query(
    'INSERT INTO supplier_invoice_files (invoice_id, file_name, file_ext, file_mime, file_size, file_sha256, created_by) SELECT ?, file_name, file_ext, file_mime, file_size, file_sha256, ? FROM supplier_invoices WHERE id = ?',
    [into.id, actor, fresh.id]);
  try {
    fs.renameSync(filePath(fresh), extraPath(into.id, { id: ins.insertId, file_ext: fresh.file_ext }));
  } catch (e) {
    await query('DELETE FROM supplier_invoice_files WHERE id = ?', [ins.insertId]).catch(() => {});
    console.error(`[supplier-invoice] could not attach file of ${fresh.id} to ${into.id}: ${e.message}`);
    return fresh; // left as its own row; the duplicate warning still shows
  }
  if (into.status === 'draft') {
    const fill = ['supplier_tax_id', 'invoice_date', 'amount', 'vat', 'category', 'paid_method', 'paid_on'].filter((k) => into[k] == null && fresh[k] != null);
    if (fill.length) await query(`UPDATE supplier_invoices SET ${fill.map((k) => `${k} = ?`).join(', ')}, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?`, [...fill.map((k) => fresh[k]), actor, into.id]);
  }
  await query("DELETE FROM supplier_invoices WHERE id = ? AND status = 'draft'", [fresh.id]);
  return { ...(await getInvoice(into.id)), merged: true, merged_file: fresh.file_name };
}
export async function readAndMerge(id, actor = null) {
  return mergeIfSame(await readInvoice(id, actor), actor);
}

// ── edit / approve / delete ───────────────────────────────────────────────────
// Once the expense is in Sumit (or may be), what Sumit was told can no longer change here.
const LOCKED_IN_SUMIT = ['supplier_name', 'supplier_tax_id', 'invoice_number', 'invoice_date', 'amount', 'category', 'paid_method', 'paid_on'];

export async function updateInvoice(id, body, actor = null) {
  const r = await getInvoice(id);
  if (r.deleted_at) throw errors.validation('הרשומה נמחקה — שחזרו אותה כדי לערוך');
  const f = cleanFields(body);
  if (['sent', 'issuing'].includes(r.sumit_status)) {
    const blocked = LOCKED_IN_SUMIT.filter((k) => k in f && String(f[k] ?? '') !== String(r[k] ?? '') && !(k === 'amount' && Number(f[k]) === Number(r[k])));
    if (blocked.length) throw errors.validation('ההוצאה כבר נשלחה לסאמיט — את הפרטים האלה משנים שם. כאן אפשר לשנות רק את ההערה והמע"מ');
  }
  if (f.recurring_id) {
    const [rule] = await query("SELECT id FROM finance_entries WHERE id = ? AND kind = 'expense' AND recurrence <> 'once' AND deleted_at IS NULL", [f.recurring_id]);
    if (!rule) throw errors.validation('ההוצאה הקבועה שנבחרה אינה קיימת');
  }
  const keys = Object.keys(f);
  if (!keys.length) return r;
  // An approved invoice stays approvable: the ledger entry and Sumit both need these.
  if (r.status === 'approved') {
    const miss = missingForApproval({ ...r, ...f });
    if (miss.length) throw errors.validation(`בחשבונית מאושרת אי אפשר להשאיר ריק: ${miss.join(', ')}`);
  }
  await query(`UPDATE supplier_invoices SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?`, [...keys.map((k) => f[k]), actor, r.id]);
  const now = await getInvoice(r.id);
  if (now.status === 'approved') await syncFinanceEntry(now);
  return getInvoice(r.id);
}

const financeTitle = (r) => `${r.supplier_name || 'ספק'}${r.invoice_number ? ` · חשבונית ${r.invoice_number}` : ''}`.slice(0, 120);
async function syncFinanceEntry(r) {
  // The bill of a recurring expense: the ledger's recurring rule already counts this
  // money every month — a second entry would count it twice.
  if (r.recurring_id) {
    if (r.finance_entry_id) {
      await query('UPDATE finance_entries SET deleted_at = COALESCE(deleted_at, UTC_TIMESTAMP()) WHERE id = ?', [r.finance_entry_id]);
      await query('UPDATE supplier_invoices SET finance_entry_id = NULL WHERE id = ?', [r.id]);
    }
    return null;
  }
  if (r.finance_entry_id) {
    await query('UPDATE finance_entries SET title = ?, category = ?, amount = ?, entry_date = ?, note = ? WHERE id = ?',
      [financeTitle(r), r.category, r.amount, r.invoice_date, r.note, r.finance_entry_id]);
    return r.finance_entry_id;
  }
  const ins = await query(
    "INSERT INTO finance_entries (kind, title, category, amount, recurrence, entry_date, note) VALUES ('expense', ?, ?, ?, 'once', ?, ?)",
    [financeTitle(r), r.category, r.amount, r.invoice_date, r.note]);
  await query('UPDATE supplier_invoices SET finance_entry_id = ? WHERE id = ?', [ins.insertId, r.id]);
  return ins.insertId;
}

// Approve: the details are final. The expense enters the finance ledger, and — when it
// says how it was paid — goes to Sumit. Returns { invoice, sumit: 'sent' | 'skipped' | 'failed' | 'unknown', message }.
export async function approveInvoice(id, body, actor = null) {
  let r = await getInvoice(id);
  if (r.deleted_at) throw errors.validation('הרשומה נמחקה');
  if (body && Object.keys(body).length) r = await updateInvoice(id, body, actor);
  const miss = missingForApproval(r);
  if (miss.length) throw errors.validation(`חסר לאישור: ${miss.join(', ')}`);
  if (r.status !== 'approved') {
    const claim = await query("UPDATE supplier_invoices SET status = 'approved', approved_at = UTC_TIMESTAMP(), approved_by = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND status = 'draft'", [actor, actor, r.id]);
    if (claim.affectedRows) await syncFinanceEntry(r);
    r = await getInvoice(r.id);
  }
  const sent = await sendToSumit(r.id, actor);
  return { invoice: await getInvoice(r.id), ...sent };
}

// Pure: may this row be sent to Sumit now, and if not, why.
export function sendBlocker(r, { on, configured }) {
  if (r.deleted_at) return 'החשבונית נמחקה — שחזרו אותה כדי לשלוח';
  if (!on) return 'השרת הזה אינו מפיק מסמכים בסאמיט — ההוצאה נשמרה בזימנא בלבד';
  if (!configured) return 'פרטי החיבור לסאמיט חסרים בשרת';
  if (r.status !== 'approved') return 'קודם מאשרים את החשבונית';
  if (r.sumit_status === 'sent') return 'ההוצאה כבר נשלחה לסאמיט';
  if (!r.paid_method) return 'לא צוין איך החשבונית שולמה — היא תישלח לסאמיט אחרי שתסמנו תשלום';
  return null;
}

// One send at a time per invoice (the page, WhatsApp and a second admin can all ask at
// once): without it two retries of a stuck row both find nothing in Sumit and both send.
export async function sendToSumit(id, actor = null) {
  const l = await withNamedLock(`supplier_invoice_${Number(id)}`, 0, () => sendToSumitLocked(id, actor));
  if (!l.locked) return { sumit: 'skipped', message: 'שליחה אחרת של החשבונית הזאת כבר מתבצעת — נסו שוב בעוד רגע' };
  return l.value;
}
async function sendToSumitLocked(id, actor = null) {
  const r = await getInvoice(id);
  const why = sendBlocker(r, { on: invoiceProvider() === 'sumit', configured: sumitConfigured() });
  if (why) return { sumit: r.sumit_status === 'sent' ? 'sent' : 'skipped', message: why };
  // A row left 'issuing' is a previous attempt with no clean answer: ask Sumit first.
  const stuck = r.sumit_status === 'issuing';
  if (!stuck) {
    const claim = await query("UPDATE supplier_invoices SET sumit_status = 'issuing', sumit_error = NULL, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND sumit_status IN ('none','failed')", [actor, r.id]);
    if (!claim.affectedRows) return { sumit: 'skipped', message: 'שליחה אחרת של החשבונית הזאת כבר מתבצעת' };
  }
  let doc;
  try {
    doc = await sumitExpense({
      supplierName: r.supplier_name, supplierTaxId: r.supplier_tax_id, invoiceNumber: r.invoice_number, invoiceDate: r.invoice_date,
      amount: Number(r.amount), category: r.category, paidMethod: r.paid_method, paidOn: r.paid_on,
      ref: `חשבונית ספק ${r.id} בזימנא`, file: { bytes: readInvoiceFile(r), name: r.file_name },
    }, { recover: stuck });
  } catch (e) {
    if (e instanceof ApiError && (!stuck || e.sumitRefused === true)) {
      await query("UPDATE supplier_invoices SET sumit_status = 'failed', sumit_error = ?, sumit_at = UTC_TIMESTAMP() WHERE id = ? AND sumit_status = 'issuing'", [String(e.message).slice(0, 255), r.id]);
      return { sumit: 'failed', message: e.message };
    }
    console.error(`[supplier-invoice] ${r.id}: sending to Sumit — outcome unknown: ${e.message}`);
    await query('UPDATE supplier_invoices SET sumit_error = ?, sumit_at = UTC_TIMESTAMP() WHERE id = ?', ['לא התקבלה תשובה מסאמיט — לא ידוע אם ההוצאה נרשמה', r.id]).catch(() => {});
    return { sumit: 'unknown', message: 'סאמיט לא ענתה ולא ידוע אם ההוצאה נרשמה. לחצו ״שלח לסאמיט״ שוב — המערכת תבדוק שם לפני שליחה חוזרת.' };
  }
  await query("UPDATE supplier_invoices SET sumit_status = 'sent', sumit_doc_id = ?, sumit_mode = ?, sumit_error = NULL, sumit_at = UTC_TIMESTAMP() WHERE id = ?", [doc.ext_id, doc.mode, r.id]);
  return { sumit: 'sent', message: doc.mode === 'test' ? 'נרשם בסאמיט (עסק בדיקות)' : 'נרשם בסאמיט' };
}

// Remove = a soft, restorable flag. The finance entry goes (and comes back) with it;
// an expense already in Sumit stays there and is cancelled there.
export async function deleteInvoice(id, actor = null) {
  const r = await getInvoice(id);
  if (r.sumit_status === 'issuing') throw errors.validation('שליחה לסאמיט לא הושלמה — בררו אותה (״שלח לסאמיט״) לפני מחיקה');
  await query('UPDATE supplier_invoices SET deleted_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND deleted_at IS NULL', [actor, r.id]);
  if (r.finance_entry_id) await query('UPDATE finance_entries SET deleted_at = UTC_TIMESTAMP() WHERE id = ? AND deleted_at IS NULL', [r.finance_entry_id]);
  return { in_sumit: r.sumit_status === 'sent' };
}
export async function restoreInvoice(id, actor = null) {
  const r = await getInvoice(id);
  const [dup] = await query('SELECT id FROM supplier_invoices WHERE file_sha256 = (SELECT file_sha256 FROM (SELECT file_sha256 FROM supplier_invoices WHERE id = ?) x) AND deleted_at IS NULL AND id <> ? LIMIT 1', [r.id, r.id]);
  if (dup) throw errors.validation('הקובץ הזה הועלה שוב בינתיים — אין צורך לשחזר');
  await query('UPDATE supplier_invoices SET deleted_at = NULL, updated_by = ? WHERE id = ?', [actor, r.id]);
  if (r.finance_entry_id) await query('UPDATE finance_entries SET deleted_at = NULL WHERE id = ?', [r.finance_entry_id]);
}
