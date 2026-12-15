// Supplier invoices by email: a superadmin forwards (or sends) a supplier's invoice to
// the invoices address of the domain; Cloudflare Email Routing hands the raw message to
// a small Worker (deploy/cloudflare/invoices-email-worker.js), which posts it to
// POST /api/v1/inbound/supplier-email with a shared secret (api/routes/internal.js).
// Every PDF / image attached becomes a DRAFT in the supplier-invoices list — exactly
// as if it had been uploaded on the page — and the sender gets a short answer.
//
// Who may send: only the address of an active superadmin. The From line of an email can
// be forged, so nothing here is trusted beyond "store a draft": every draft still has to
// be checked and approved by a person before it counts for anything.
import { query } from '../db/pool.js';
import { ApiError } from '../config/errors.js';
import { uploadInvoice, readAndMerge, sniffFile } from './supplierInvoices.js';

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 10;
// A picture this small is a logo or a signature of the mail itself, not an invoice.
const MIN_IMAGE_BYTES = 20 * 1024;

// Pure: the attachments worth storing, from a parsed message (mailparser).
export function invoiceAttachments(parsed) {
  const out = [];
  for (const a of parsed?.attachments || []) {
    const bytes = Buffer.isBuffer(a?.content) ? a.content : null;
    if (!bytes || !bytes.length || bytes.length > MAX_BYTES) continue;
    const kind = sniffFile(bytes);
    if (!kind) continue;
    if (kind.ext !== 'pdf' && (bytes.length < MIN_IMAGE_BYTES || a.contentDisposition === 'inline' || a.related)) continue;
    out.push({ bytes, name: a.filename || `email.${kind.ext}` });
    if (out.length >= MAX_FILES) break;
  }
  return out;
}

// Pure: the sender's address, lower-cased — or null.
export function senderOf(parsed) {
  const a = parsed?.from?.value?.[0]?.address;
  return a ? String(a).trim().toLowerCase() : null;
}

// Pure: the answer mailed back to the sender.
export function emailAnswer(results, url) {
  const stored = results.filter((r) => r.ok);
  // Several files of one invoice (an invoice and its receipt) are one line.
  const byInvoice = new Map();
  for (const r of stored) { const e = byInvoice.get(r.invoice.id) || { ...r, files: 0 }; e.files += 1; e.invoice = r.invoice; byInvoice.set(r.invoice.id, e); }
  const ok = [...byInvoice.values()];
  const bad = results.filter((r) => !r.ok);
  const lines = [];
  if (!results.length) lines.push('לא מצאתי במייל קובץ PDF או תמונה של חשבונית, ולכן לא נשמר דבר.');
  if (ok.length) {
    lines.push(ok.length === 1 ? 'החשבונית נשמרה וממתינה לאישור:' : `${ok.length} חשבוניות נשמרו וממתינות לאישור:`);
    for (const r of ok) {
      const i = r.invoice;
      const what = [i.supplier_name, i.invoice_number && `חשבונית ${i.invoice_number}`, i.amount != null && `₪${Number(i.amount).toLocaleString('he-IL', { minimumFractionDigits: 2 })}`].filter(Boolean).join(' · ');
      const extra = r.files > 1 ? ` — ${r.files} קבצים של אותה חשבונית` : i.merged ? ' — צורף לחשבונית שכבר קיימת' : '';
      lines.push(`• ${what || i.file_name}${extra}${i.ai_note ? ` (${i.ai_note})` : ''}`);
    }
  }
  for (const r of bad) lines.push(`• ${r.name}: לא נשמר — ${r.error}`);
  lines.push('', `לבדיקה ואישור: ${url}`);
  return lines.join('\n');
}

async function isSuperadmin(email) {
  if (!email) return null;
  const [a] = await query("SELECT id FROM admins WHERE role = 'superadmin' AND is_active = TRUE AND LOWER(email) = ? LIMIT 1", [email]);
  return a || null;
}

// The raw message → drafts. Returns { sender, stored, results } or throws 403 for a
// sender that is not a superadmin (the Worker then rejects the message).
export async function receiveInvoiceEmail(raw) {
  const { simpleParser } = await import('mailparser');
  const parsed = await simpleParser(raw, { skipImageLinks: true });
  const sender = senderOf(parsed);
  const admin = await isSuperadmin(sender);
  if (!admin) throw new ApiError(403, 'SENDER_NOT_ALLOWED', 'sender is not allowed');
  const results = [];
  for (const f of invoiceAttachments(parsed)) {
    try {
      // Stored now, read afterwards (readStored): reading takes up to a minute per file,
      // and the Worker that handed the message over must be answered long before that.
      results.push({ ok: true, name: f.name, invoice: await uploadInvoice({ bytes: f.bytes, name: f.name, actor: `admin:${admin.id}`, read: false }) });
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(`[supplier-invoice] email attachment ${f.name} not stored: ${e.message}`);
      results.push({ ok: false, name: f.name, error: e instanceof ApiError ? e.message : 'שגיאה בשמירה' });
    }
  }
  return { sender, adminId: admin.id, subject: String(parsed.subject || '').slice(0, 120), stored: results.filter((r) => r.ok).length, results };
}

// After the Worker was answered: read every stored draft (never throws), so the answer
// mailed to the sender can say what each one is.
export async function readStored(out) {
  for (const r of out.results) {
    if (!r.ok) continue;
    try { r.invoice = await readAndMerge(r.invoice.id, `admin:${out.adminId}`); } catch (e) { console.error(`[supplier-invoice] reading emailed draft ${r.invoice.id}: ${e.message}`); }
  }
  return out;
}
