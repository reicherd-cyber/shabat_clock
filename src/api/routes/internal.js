// Server-to-server calls between our own instances (no browser session).
//
// POST /api/v1/internal/recordings/publish — the dev server asking production to
// put a demo recording live (services/ivrAudio.js). Dev cannot do it alone: the
// databases are separate, and a live file without production's settings row is
// never played. Two guards: (1) it answers only a caller on this machine — both
// servers live on one droplet and dev calls http://127.0.0.1:<port>; anything that
// came through nginx carries X-Forwarded-For and is turned away, so the route is
// not reachable from the internet at all; (2) a shared secret
// (RECORDINGS_PUBLISH_SECRET, the same value in both .env files). It answers 404
// anywhere but production, with no secret configured, or to a non-local caller —
// the route does not exist as far as a prober can tell.
import { Router, raw } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { errors } from '../../config/errors.js';
import { receivePublishedRecording } from '../../services/ivrAudio.js';
import { logAction } from '../../services/audit.js';
import { receiveInvoiceEmail, readStored, emailAnswer } from '../../services/supplierInvoiceEmail.js';
import { sendEmail } from '../../services/email.js';

export const internalRouter = Router();

const MIN_SECRET = 24;

// A direct connection from this machine, not one relayed by the reverse proxy.
export function isLocalCaller(req) {
  const addr = String(req.socket?.remoteAddress || '');
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'];
}

export function publishSecretOk(given, expected = env.recordingsPublish.secret) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return b.length >= MIN_SECRET && a.length === b.length && timingSafeEqual(a, b);
}

internalRouter.post('/internal/recordings/publish', async (req, res, next) => {
  try {
    if (env.nodeEnv !== 'production' || env.recordingsPublish.secret.length < MIN_SECRET || !isLocalCaller(req)) throw errors.notFound();
    if (!publishSecretOk(req.get('x-publish-secret'))) throw errors.forbidden();
    const b = req.body || {};
    const out = await receivePublishedRecording(b);
    const adminId = Number.isInteger(b.admin_id) && b.admin_id > 0 ? b.admin_id : null;
    await logAction(adminId ? { type: 'admin', id: adminId } : { type: 'system', id: null },
      'publish_to_prod', 'ivr_recording', null, { key: out.key, text: out.text, voice: out.voice, via: 'dev' });
    res.json(out);
  } catch (e) { next(e); }
});

// POST /api/v1/inbound/supplier-email — a raw email (RFC 822) from the Cloudflare Email
// Worker of the invoices address (deploy/cloudflare/invoices-email-worker.js). Its
// PDF / image attachments become supplier-invoice drafts. One guard a prober can meet:
// the shared secret (SUPPLIER_EMAIL_SECRET, 24+ characters). Without it configured, or
// with a wrong one, the route answers 404 — it does not exist. A sender that is not a
// superadmin gets 403, which the Worker turns into a rejection of the message.
function supplierSecretOk(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(env.supplierEmail.secret);
  return b.length >= MIN_SECRET && a.length === b.length && timingSafeEqual(a, b);
}
internalRouter.post('/inbound/supplier-email', raw({ type: () => true, limit: '25mb' }), async (req, res, next) => {
  try {
    if (!supplierSecretOk(req.get('x-zimna-secret'))) throw errors.notFound();
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw errors.validation('empty message');
    const out = await receiveInvoiceEmail(req.body);
    await logAction({ type: 'admin', id: out.adminId }, 'supplier_invoice.email', 'supplier_invoice', null, { after: { from: out.sender, subject: out.subject, stored: out.stored, files: out.results.length } });
    // Reading the drafts and answering the sender happen after the Worker got its answer:
    // it only needs to know the message arrived (and would reject it on a slow reply).
    readStored(out).then(() => sendEmail({ to: out.sender, subject: `חשבוניות ספקים: ${out.stored ? `התקבלו ${out.stored} קבצים` : 'לא נשמר דבר'}`, text: emailAnswer(out.results, `${env.publicUrl}/admin/supplier-invoices`), kind: 'חשבוניות ספקים', adminId: out.adminId }))
      .catch((e) => console.error('[supplier-invoice] answer email:', e.message));
    res.json({ stored: out.stored, files: out.results.length });
  } catch (e) { next(e); }
});
