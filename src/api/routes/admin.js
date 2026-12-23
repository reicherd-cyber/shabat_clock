// §3.3 admin panel. support = read-only [D15]; every write audit-logged.
import { Router, raw } from 'express';
import { query, withTransaction, withNamedLock, pool, poolStats } from '../../db/pool.js';
import { invoiceParty, parseBilling } from '../../services/orderBilling.js';
import { errors, ApiError } from '../../config/errors.js';
import { requireAdmin, requireWrite, requireSuperadmin, signUserToken, invalidateSession } from '../middleware.js';
import { isIP } from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// The Shelly LAN wizard fetches http://<ip>/rpc — only a literal IP address may
// get there (never a hostname/path the server would then request on the
// caller's behalf). MQTT-transport devices carry no ip at all.
const cleanLanIp = (transport, ip) => {
  const v = String(ip || '').trim();
  if (transport !== 'lan') return '';
  if (!isIP(v)) throw errors.validation('כתובת IP לא תקינה', { ip: 'IPv4/IPv6 literal' });
  return v;
};
import { createUser, getUser, setPin, bcryptHash, setUserEmailAdmin, primaryEmailOf } from '../../services/users.js';
import { createOrder, addPayment, leadForUser, staleItemsAfterEdit } from '../../services/crm.js';
import { buildCatalog, priceOrder } from '../../services/catalog.js';
import { createQuote, listQuotes, quoteWithLead, approveQuote, cleanValidUntil, quoteLock } from '../../services/quotes.js';
import { cardPayStatus, ensurePayToken, proformaCurrent, orderWithLead, TEST_ORDER, isSuperTestOrder } from '../../services/cardcom.js';
import { createManualDocument, createProformaDocument, docsStatus, docMethods, docsProviderName, invoiceOrderLock, docColumns, DOC_SET_SQL, cancelPaymentInvoice, releasable } from '../../services/invoicing.js';
import { contactCard } from '../../services/contactCard.js';
import { ensureContact } from '../../services/contacts.js';
import { bridgeCall, callMode } from '../../services/outboundCall.js';
import { normalizePhone, isValidIsraeliPhone } from '../../services/phone.js';
import { provisionDevice, rotateSecret, patchDevice, listAllDevices, probeShelly, registerShellyDevice, transferDevice, transferPreview, returnDeviceToStock, replacementCandidates, replaceHardware, markPreparedReusable, deviceUnitHistory } from '../../services/devices.js';
import { adminCreateRelay, adminDeleteRelay, patchRelay } from '../../services/relays.js';
import { createSchedule, updateSchedule, deleteSchedule, listSchedules } from '../../services/schedules.js';
import { listSettings, putSettings, getSetting } from '../../services/settings.js';
import {
  listRecordings, generateRecording, savePendingFromUpload, fetchPendingAudio,
  uploadPendingRecording, uploadAllPending, discardPending, discardAllPending, undoLastUpload, fetchRecordingAudio,
  setRecordingHidden, publishDevToProd, publishAllDevToProd, discardDevOverride, saveRecordingText,
} from '../../services/ivrAudio.js';
import { getAdminHistory } from '../../services/history.js';
import { getVoiceCosts, addRate, RATE_KINDS } from '../../services/voiceCosts.js';
import { listHelpChats } from '../../services/helpChats.js';
import { getFinance, createFinanceEntry, updateFinanceEntry, softDeleteFinanceEntry, restoreFinanceEntry } from '../../services/finance.js';
import {
  listInvoices, getInvoice, readInvoiceFileNo, uploadInvoice, readInvoice, updateInvoice, approveInvoice, sendToSumit, deleteInvoice, restoreInvoice,
} from '../../services/supplierInvoices.js';
import { getPeriodClose } from '../../services/periodClose.js';
import { recentFailureCount } from '../../services/authFailures.js';
import { auditLog } from '../../services/audit.js';
import { listPasskeys, registrationOptions, registerPasskey, deletePasskey, rpId as passkeyRpId } from '../../services/passkeys.js';
import { listReplies, markRepliesSeen, insertReply, cleanReplyBody, notifyUserOfReply } from '../../services/supportThread.js';
import { notifyWhatsappReply } from '../../whatsapp/bot.js';
import { readVoicemail, fetchVoicemail } from '../../services/voicemail.js';
import { fetchCallRecording, readCallRecording, archiveCallRecordingInBackground, recordingState, wavSeconds } from '../../services/callRecording.js';
import { sendEmail, sendBroadcast, broadcastRecipientCount, htmlToText, buildEmailHtml } from '../../services/email.js';
import { saveEmailImage } from '../../services/emailImages.js';
import { saveEmailAttachment, resolveAttachments } from '../../services/emailAttachments.js';
import { brokerConnected } from '../../mqtt/client.js';
import { healthSnapshot } from '../../monitor/health.js';
import { generateSecret, otpauthUri } from '../../services/totp.js';
import { consumeTotp, TOTP_REPLAY_MSG, TOTP_BAD_MSG } from '../../services/adminTotp.js';
import { encryptSecret, decryptSecret } from '../../services/secretbox.js';
import QRCode from 'qrcode';

export const adminRouter = Router();
adminRouter.use(requireAdmin);

const audit = (req, action, entity, id, diff) => auditLog(req.auth.adminId, action, entity, id, diff);

// Day buckets in the CLIENT's local day for per-day charts: `column` holds UTC;
// `tz` is the browser's IANA zone (DST-correct per row via CONVERT_TZ) with
// `tz_offset` (minutes from UTC right now) as the fallback should the server
// lack timezone tables. A 01:30 IDT row belongs to that date, not to the UTC
// day before. Returns the SQL expression and the params it needs IN FRONT of
// the WHERE params.
function localDayExpr(req, column) {
  const off = Math.max(-840, Math.min(840, Math.round(Number(req.query.tz_offset) || 0)));
  const zone = /^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$/.test(String(req.query.tz || '')) ? String(req.query.tz) : null;
  return {
    expr: zone ? `COALESCE(CONVERT_TZ(${column}, '+00:00', ?), ${column} + INTERVAL ${off} MINUTE)` : `${column} + INTERVAL ${off} MINUTE`,
    params: zone ? [zone] : [],
  };
}
// DATE_FORMAT yields a string; a DATE column would come back as a Date.
const dayKey = (d) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10));
// A positive integer id from the query string, else null (NaN would reach the SQL as a bare token).
const idParam = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
// created_by/updated_by stamp value for rows this admin touches.
const adminActor = (req) => `admin:${req.auth.adminId}`;

// ── 2FA (TOTP) enrollment for the logged-in admin's own account ──
adminRouter.get('/2fa/status', async (req, res, next) => {
  try {
    const [a] = await query('SELECT totp_enabled FROM admins WHERE id = ?', [req.auth.adminId]);
    res.json({ enabled: !!a?.totp_enabled });
  } catch (e) { next(e); }
});

// Generate a fresh secret (stored but NOT yet enforced) + a scannable QR. Re-running
// before enable() overwrites the pending secret; harmless. When 2FA is ALREADY on,
// a valid current code is required first — otherwise a hijacked session could
// use "setup" to switch enforcement off and plant its own secret.
adminRouter.post('/2fa/setup', async (req, res, next) => {
  try {
    const [a] = await query('SELECT id, email, totp_secret, totp_enabled, totp_last_counter FROM admins WHERE id = ?', [req.auth.adminId]);
    if (a?.totp_enabled) {
      const v = await consumeTotp(a, req.body?.code);
      if (v !== 'ok') throw errors.validation(v === 'replay' ? TOTP_REPLAY_MSG : 'נדרש קוד אימות נוכחי כדי להגדיר מחדש', { code: 'current TOTP required' });
    }
    const secret = generateSecret();
    // A new secret is a new counter space: the first code of the new app may
    // fall in the very step just consumed above.
    await query('UPDATE admins SET totp_secret = ?, totp_enabled = FALSE, totp_last_counter = NULL WHERE id = ?', [secret, req.auth.adminId]);
    if (a?.totp_enabled) audit(req, 'reset_2fa', 'admin', req.auth.adminId);
    const uri = otpauthUri(secret, a.email);
    const qr = await QRCode.toDataURL(uri);
    res.json({ secret, uri, qr });
  } catch (e) { next(e); }
});

// Confirm a code from the app to switch enforcement on.
adminRouter.post('/2fa/enable', async (req, res, next) => {
  try {
    const [a] = await query('SELECT id, totp_secret, totp_enabled, totp_last_counter FROM admins WHERE id = ?', [req.auth.adminId]);
    if (!a?.totp_secret) throw errors.validation('אין סוד להפעלה, התחל מחדש את ההגדרה');
    const v = await consumeTotp(a, req.body?.code);
    if (v !== 'ok') throw errors.validation(v === 'replay' ? TOTP_REPLAY_MSG : TOTP_BAD_MSG);
    await query('UPDATE admins SET totp_enabled = TRUE WHERE id = ?', [req.auth.adminId]);
    audit(req, 'enable_2fa', 'admin', req.auth.adminId);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Turn 2FA off — requires a valid current code so a hijacked session can't silently disable it.
adminRouter.post('/2fa/disable', async (req, res, next) => {
  try {
    const [a] = await query('SELECT id, totp_secret, totp_enabled, totp_last_counter FROM admins WHERE id = ?', [req.auth.adminId]);
    if (!a?.totp_enabled) return res.json({ ok: true });
    const v2 = await consumeTotp(a, req.body?.code);
    if (v2 !== 'ok') throw errors.validation(v2 === 'replay' ? TOTP_REPLAY_MSG : TOTP_BAD_MSG);
    await query('UPDATE admins SET totp_enabled = FALSE, totp_secret = NULL WHERE id = ?', [req.auth.adminId]);
    audit(req, 'disable_2fa', 'admin', req.auth.adminId);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── passkeys (fingerprint / face / device PIN sign-in, services/passkeys.js) ──
// Registering needs a current 2FA code when 2FA is on: a hijacked session must
// not be able to plant a key of its own (same rule as /2fa/setup).
adminRouter.get('/passkeys', async (req, res, next) => {
  try { res.json({ rows: await listPasskeys(req.auth.adminId), rp_id: passkeyRpId() }); } catch (e) { next(e); }
});
adminRouter.post('/passkeys/register-options', async (req, res, next) => {
  try {
    const [a] = await query('SELECT id, email, name, totp_secret, totp_enabled, totp_last_counter FROM admins WHERE id = ?', [req.auth.adminId]);
    if (a?.totp_enabled) {
      const v = await consumeTotp(a, req.body?.code);
      if (v !== 'ok') throw errors.validation(v === 'replay' ? TOTP_REPLAY_MSG : 'נדרש קוד אימות נוכחי כדי להוסיף מפתח גישה', { code: 'current TOTP required' });
    }
    res.json(await registrationOptions({ adminId: a.id, email: a.email, name: a.name }));
  } catch (e) { next(e); }
});
adminRouter.post('/passkeys/register', async (req, res, next) => {
  try {
    const r = await registerPasskey({ adminId: req.auth.adminId, challengeId: req.body?.challengeId, response: req.body?.response, label: req.body?.label });
    audit(req, 'passkey_add', 'admin', req.auth.adminId, { after: { passkey_id: r.id, name: r.name } });
    res.status(201).json(r);
  } catch (e) { next(e); }
});
adminRouter.delete('/passkeys/:id', async (req, res, next) => {
  try {
    const id = idParam(req.params.id);
    if (!id) throw errors.notFound();
    await deletePasskey({ adminId: req.auth.adminId, id });
    audit(req, 'passkey_remove', 'admin', req.auth.adminId, { after: { passkey_id: id } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── users [D39]: no DELETE ever; terminal state is status='suspended' ──
adminRouter.get('/users', async (req, res, next) => {
  try {
    res.json(await query(
      `SELECT u.id, u.full_name, u.ivr_code, u.require_pin, u.status, u.notes, u.email, u.created_at,
              (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.device_type <> 'demo') AS device_count,
              (SELECT GROUP_CONCAT(p.phone ORDER BY p.is_primary DESC, p.id SEPARATOR ' ')
                 FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL) AS phones_text
       FROM users u ORDER BY u.id DESC`,
    ));
  } catch (e) { next(e); }
});

adminRouter.get('/users/:id', async (req, res, next) => {
  try {
    const user = await getUser(req.params.id);
    if (!user) throw errors.notFound();
    user.phones = await query('SELECT id, phone, label, is_primary, verified_at FROM user_phones WHERE user_id = ? AND deleted_at IS NULL', [user.id]);
    res.json(user);
  } catch (e) { next(e); }
});

adminRouter.post('/users', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const user = await createUser({
      full_name: b.full_name, pin: b.pin,
      require_pin: Boolean(b.require_pin), notes: b.notes ?? null,
      email: b.email ?? null, actor: adminActor(req),
    });
    // Admin-created phones are verified immediately — audit-logged (§3.2 [D34]).
    for (const p of b.phones || []) {
      const phone = normalizePhone(p.phone ?? p);
      if (!isValidIsraeliPhone(phone)) throw errors.validation('Invalid phone', { phone });
      await query(
        'INSERT INTO user_phones (user_id, phone, label, is_primary, verified_at, created_by) VALUES (?,?,?,?,UTC_TIMESTAMP(),?)',
        [user.id, phone, p.label ?? null, p.is_primary ? 1 : 0, adminActor(req)],
      ).catch((e) => {
        if (e.code === 'ER_DUP_ENTRY') throw errors.conflict('CONFLICT', `המספר ${phone} כבר משויך לחשבון אחר — מספר טלפון יכול להשתייך לחשבון אחד בלבד`);
        throw e;
      });
    }
    await audit(req, 'create', 'user', user.id, { after: { full_name: b.full_name, phones: b.phones } });
    res.status(201).json(user);
  } catch (e) { next(e); }
});

adminRouter.patch('/users/:id', requireWrite, async (req, res, next) => {
  try {
    const before = await getUser(req.params.id);
    if (!before) throw errors.notFound();
    const fields = {};
    for (const k of ['full_name', 'require_pin', 'status', 'notes']) {
      if (req.body?.[k] !== undefined) fields[k] = req.body[k];
    }
    if (Object.keys(fields).length) {
      fields.updated_by = adminActor(req);
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      await query(`UPDATE users SET ${sets} WHERE id = ?`, [...Object.values(fields), req.params.id]);
    }
    // The admin's single email field manages the user's PRIMARY address in
    // user_emails (a live primary is unique across accounts — enforced inside; the
    // users.email mirror column is written there, never directly here).
    if (req.body?.email !== undefined) {
      await setUserEmailAdmin({ userId: Number(req.params.id), email: req.body.email, actor: adminActor(req) });
      invalidateSession('user', Number(req.params.id)); // a cleared primary ends sessions that entered through it now
      fields.email = req.body.email; // audit-diff visibility only
    }
    // Add a verified phone directly (admin path). The phone column is globally
    // UNIQUE even across soft-deleted rows, so re-adding this user's own removed
    // number revives that row instead of failing on the dup.
    if (req.body?.add_phone) {
      const phone = normalizePhone(req.body.add_phone);
      if (!isValidIsraeliPhone(phone)) throw errors.validation('Invalid phone', { phone });
      const [existing] = await query('SELECT id, user_id, deleted_at FROM user_phones WHERE phone = ?', [phone]);
      if (existing && Number(existing.user_id) !== Number(req.params.id)) {
        throw errors.conflict('CONFLICT', `המספר ${phone} כבר משויך לחשבון אחר — מספר טלפון יכול להשתייך לחשבון אחד בלבד`);
      }
      if (existing && existing.deleted_at == null) {
        throw errors.conflict('CONFLICT', `המספר ${phone} כבר קיים בחשבון הזה`);
      }
      if (existing) {
        await query('UPDATE user_phones SET deleted_at = NULL, verified_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?',
          [adminActor(req), existing.id]);
      } else {
        await query(
          'INSERT INTO user_phones (user_id, phone, verified_at, created_by) VALUES (?,?,UTC_TIMESTAMP(),?)',
          [req.params.id, phone, adminActor(req)],
        );
      }
    }
    await audit(req, 'update', 'user', Number(req.params.id), { before, after: fields });
    res.json(await getUser(req.params.id));
  } catch (e) { next(e); }
});

// ── user phones (admin path): edit/remove without any OTP — the admin entry is
// the verification, matching add_phone; every change audit-logged. Same rules as
// the user flow otherwise: one account per number, remove = soft deleted_at flip
// (re-adding the number revives the row). No last-phone guard here — an admin
// may deliberately strip a number, and the flip is reversible.
adminRouter.patch('/users/:id/phones/:phoneId', requireWrite, async (req, res, next) => {
  try {
    const [row] = await query('SELECT * FROM user_phones WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
      [req.params.phoneId, req.params.id]);
    if (!row) throw errors.notFound();
    const sets = {};
    if (req.body?.phone !== undefined) {
      const phone = normalizePhone(req.body.phone);
      if (!isValidIsraeliPhone(phone)) throw errors.validation('Invalid phone', { phone });
      sets.phone = phone;
    }
    if (req.body?.label !== undefined) sets.label = String(req.body.label).trim() || null;
    if (!Object.keys(sets).length) return res.json({ ok: true });
    sets.updated_by = adminActor(req);
    const clauses = Object.keys(sets).map((k) => `${k} = ?`);
    if (sets.phone) clauses.push('verified_at = UTC_TIMESTAMP()');
    await query(`UPDATE user_phones SET ${clauses.join(', ')} WHERE id = ?`, [...Object.values(sets), row.id])
      .catch((e) => {
        if (e.code === 'ER_DUP_ENTRY') throw errors.conflict('CONFLICT', `המספר ${sets.phone} כבר קיים במערכת — מספר טלפון יכול להשתייך לחשבון אחד בלבד`);
        throw e;
      });
    await audit(req, 'update', 'user_phone', row.id, { before: { phone: row.phone, label: row.label }, after: sets });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.delete('/users/:id/phones/:phoneId', requireWrite, async (req, res, next) => {
  try {
    const [row] = await query('SELECT * FROM user_phones WHERE id = ? AND user_id = ? AND deleted_at IS NULL',
      [req.params.phoneId, req.params.id]);
    if (!row) throw errors.notFound();
    await query('UPDATE user_phones SET deleted_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [adminActor(req), row.id]);
    await audit(req, 'delete', 'user_phone', row.id, { before: { phone: row.phone } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.post('/users/:id/pin-reset', requireWrite, async (req, res, next) => {
  try {
    await setPin(Number(req.params.id), req.body?.new_pin);
    await audit(req, 'pin_reset', 'user', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.post('/users/:id/impersonate', requireSuperadmin, async (req, res, next) => {
  try {
    const user = await getUser(req.params.id);
    if (!user) throw errors.notFound();
    await audit(req, 'impersonate', 'user', user.id);
    // The account's primary address rides along as the "looking through"
    // address: the user panel then shows the admin the same account box its
    // owner sees (shared accounts) — see signUserToken.
    const viewAs = await primaryEmailOf(user.id);
    res.json({ token: signUserToken(user.id, req.auth.adminId, null, { viewAs }) });
  } catch (e) { next(e); }
});

// ── devices ──
adminRouter.get('/devices', async (req, res, next) => {
  try { res.json(await listAllDevices()); } catch (e) { next(e); }
});

// Every live channel across the fleet — feeds the channel filter on pages that
// list per-relay data (history). Light row: no state, no schedules.
// ?all=1 → every relay that ever existed (removed devices, soft-deleted
// relays too) — the action log resolves channel ids in historic plan bodies.
adminRouter.get('/relays', async (req, res, next) => {
  try {
    const all = req.query.all === '1';
    res.json(await query(
      `SELECT r.id, r.device_id, r.user_id, r.relay_no, r.name, r.ivr_digit, r.is_enabled, (r.deleted_at IS NOT NULL) AS removed
       FROM relays r JOIN devices d ON d.id = r.device_id
       ${all ? '' : 'WHERE r.deleted_at IS NULL AND d.is_enabled = TRUE'} ORDER BY r.device_id, r.relay_no`,
    ));
  } catch (e) { next(e); }
});

// Secret + QR returned exactly once; endpoint excluded from body logging (app.js).
adminRouter.post('/devices/provision', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await provisionDevice({
      user_id: Number(b.user_id), name: b.name, relay_count: b.relay_count,
      device_uid: b.device_uid || null, timezone: b.timezone, actor: adminActor(req),
    });
    await audit(req, 'provision', 'device', result.device.id, { after: { name: b.name, user_id: b.user_id, relay_count: b.relay_count } });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

// Remote-Shelly onboarding: creates broker credentials + ACL for the device and
// returns the one-time setup script for a person on the device's LAN. The script
// embeds the fresh password, so it is returned once and never logged/audited.
adminRouter.post('/shelly/onboard', requireWrite, async (req, res, next) => {
  try {
    // A MAC that is a live customer device answers 409 DEVICE_REGISTERED unless the
    // admin confirmed — re-minting rotates the password that device is using.
    const { onboardShelly } = await import('../../services/shellyOnboard.js');
    const result = await onboardShelly({
      mac: req.body?.mac, statusBase: `${req.protocol}://${req.get('host')}`, confirm: req.body?.confirm === true,
    });
    await audit(req, 'onboard_shelly', 'device', null, { after: { mac: result.mac, confirmed_registered: req.body?.confirm === true } });
    res.json(result);
  } catch (e) { next(e); }
});

// Universal phone installer — no MAC needed here; the on-site helper types it and the
// page mints that device's credentials via the public prepare endpoint. Each file is
// an installer_tokens row (revocable); audience decides TTL + whether the admin's
// saved Wi-Fi rides along (internal only — never into a customer's hands).
adminRouter.post('/shelly/universal-installer', requireWrite, async (req, res, next) => {
  try {
    const [row] = await query('SELECT default_wifi_ssid, default_wifi_pass FROM admins WHERE id = ?', [req.auth.adminId]);
    const { universalInstaller } = await import('../../services/shellyOnboard.js');
    const result = await universalInstaller({
      statusBase: `${req.protocol}://${req.get('host')}`, adminId: req.auth.adminId,
      audience: String(req.body?.audience || ''), label: req.body?.label,
      wifiSsid: row?.default_wifi_ssid || '', wifiPass: decryptSecret(row?.default_wifi_pass),
    });
    await audit(req, 'universal_installer', 'installer_token', null,
      { after: { audience: result.audience, valid_days: result.valid_days, jti: result.jti, label: req.body?.label || null } });
    res.json(result);
  } catch (e) { next(e); }
});

// A unit's sticker (logo · MAC · model · our record) as a ready-to-print page — any
// MAC (inventory or customer device), or test=1 for a random one to dial in the roll.
adminRouter.get('/shelly/sticker', async (req, res, next) => {
  try {
    const { stickerFor } = await import('../../services/shellyOnboard.js');
    res.json({ html: await stickerFor({ mac: req.query.mac, device_id: req.query.device_id, test: String(req.query.test || '') === '1', auto: String(req.query.auto || '') === '1' }) });
  } catch (e) { next(e); }
});

// Issued installer files: who made them, for whom, how often used, live/revoked.
adminRouter.get('/shelly/installers', async (req, res, next) => {
  try {
    const { listInstallerTokens } = await import('../../services/shellyOnboard.js');
    res.json(await listInstallerTokens());
  } catch (e) { next(e); }
});

// Revoke = soft flip (restorable until the file's own expiry). A revoked file's
// prepare calls answer "קובץ ההתקנה בוטל" on the phone.
adminRouter.post('/shelly/installers/:id/revoke', requireWrite, async (req, res, next) => {
  try {
    const { setInstallerTokenRevoked } = await import('../../services/shellyOnboard.js');
    await setInstallerTokenRevoked(Number(req.params.id), true, req.auth.adminId);
    await audit(req, 'revoke', 'installer_token', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});
adminRouter.post('/shelly/installers/:id/restore', requireWrite, async (req, res, next) => {
  try {
    const { setInstallerTokenRevoked } = await import('../../services/shellyOnboard.js');
    await setInstallerTokenRevoked(Number(req.params.id), false, req.auth.adminId);
    await audit(req, 'restore', 'installer_token', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── Home-prep flow (superadmin): saved Wi-Fi + browser-link provisioning ──
adminRouter.get('/shelly/prep-wifi', requireSuperadmin, async (req, res, next) => {
  try {
    const [row] = await query('SELECT default_wifi_ssid, default_wifi_pass FROM admins WHERE id = ?', [req.auth.adminId]);
    res.json({ admin_id: req.auth.adminId, ssid: row?.default_wifi_ssid || '', pass: decryptSecret(row?.default_wifi_pass) });
  } catch (e) { next(e); }
});

adminRouter.patch('/shelly/prep-wifi', requireSuperadmin, async (req, res, next) => {
  try {
    await query('UPDATE admins SET default_wifi_ssid = ?, default_wifi_pass = ? WHERE id = ?',
      [String(req.body?.ssid || '').slice(0, 64) || null, encryptSecret(String(req.body?.pass || '').slice(0, 128)), req.auth.adminId]);
    await audit(req, 'update', 'admin', req.auth.adminId, { after: { default_wifi_ssid: req.body?.ssid } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Mint credentials + build the three paste-in-browser links (192.168.33.1).
adminRouter.post('/shelly/prep', requireSuperadmin, async (req, res, next) => {
  try {
    // The screen's current values win (per-device override); account default fills gaps.
    const [row] = await query('SELECT default_wifi_ssid, default_wifi_pass FROM admins WHERE id = ?', [req.auth.adminId]);
    const { prepLinks } = await import('../../services/shellyOnboard.js');
    const result = await prepLinks({
      mac: req.body?.mac, confirm: req.body?.confirm === true,
      wifiSsid: String(req.body?.wifi_ssid ?? '') || row?.default_wifi_ssid || '',
      wifiPass: String(req.body?.wifi_pass ?? '') || decryptSecret(row?.default_wifi_pass),
    });
    await audit(req, 'prep_shelly', 'device', null, { after: { mac: result.mac } });
    res.json(result);
  } catch (e) { next(e); }
});

// Poll: waiting → (device dials in on interim config) → securing → ready.
adminRouter.post('/shelly/prep-status', requireSuperadmin, async (req, res, next) => {
  try {
    const { prepStatus } = await import('../../services/shellyOnboard.js');
    res.json(await prepStatus({ mac: req.body?.mac, adminId: req.auth.adminId }));
  } catch (e) { next(e); }
});

// ── Shelly wizard: probe (read-only reachability + identity) then register ──
adminRouter.post('/shelly/probe', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const transport = b.transport === 'mqtt' ? 'mqtt' : 'lan';
    res.json(await probeShelly({
      transport, ip: cleanLanIp(transport, b.ip), mac: String(b.mac || '').trim(),
    }));
  } catch (e) { next(e); }
});

adminRouter.post('/shelly/register', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const transport = b.transport === 'mqtt' ? 'mqtt' : 'lan';
    const result = await registerShellyDevice({
      userId: Number(b.user_id),
      transport,
      ip: cleanLanIp(transport, b.ip), mac: String(b.mac || '').trim(),
      name: b.name, relays: b.relays, actor: adminActor(req),
      offline: b.offline === true, relay_count: b.relay_count,
    });
    await audit(req, 'register_shelly', 'device', result.id, { after: { ip: b.ip, mac: b.mac, transport: b.transport, user_id: b.user_id, offline: b.offline === true } });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

adminRouter.post('/devices/:id/rotate-secret', requireWrite, async (req, res, next) => {
  try {
    const result = await rotateSecret(Number(req.params.id), req.body || {});
    await audit(req, 'rotate_secret', 'device', Number(req.params.id));
    res.json(result);
  } catch (e) { next(e); }
});

// recovery: present when the patch re-enabled a removed device — reports which
// stashed identity bits (UID / IVR digits) could not be restored because another
// device claimed them meanwhile.
adminRouter.patch('/devices/:id', requireWrite, async (req, res, next) => {
  try {
    const recovery = await patchDevice(Number(req.params.id), req.body || {}, { actor: adminActor(req) });
    await audit(req, 'update', 'device', Number(req.params.id), { after: req.body });
    res.json({ ok: true, recovery });
  } catch (e) { next(e); }
});

// A customer's Shelly goes back to the prepared-devices inventory (the device
// row is suspended, restorable; the inventory lists the unit as ready again).
adminRouter.post('/devices/:id/return-to-stock', requireWrite, async (req, res, next) => {
  try {
    const result = await returnDeviceToStock(Number(req.params.id), { actor: adminActor(req) });
    await audit(req, 'return_to_stock', 'device', Number(req.params.id), { after: result });
    res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});

// Business, money and system administration are superadmin-only; the
// read-only support role keeps customers, devices, schedules, calls, tickets.
adminRouter.use(['/crm', '/finance', '/billing', '/voice-costs', '/db', '/admins'], (req, res, next) => {
  // The customer/contact list is customer data the support role is meant to see
  // (the tasks page links a task to a customer with it).
  if (req.method === 'GET' && req.baseUrl.endsWith('/crm') && req.path === '/contacts') return next();
  return requireSuperadmin(req, res, next);
});

// Prepared-devices inventory: prepared units awaiting activation + history.
adminRouter.get('/shelly/inventory', async (req, res, next) => {
  try {
    res.json(await query(
      `SELECT p.*, u.full_name AS activated_user_name
       FROM prepared_devices p LEFT JOIN users u ON u.id = p.activated_user_id
       ORDER BY (p.status = 'prepared') DESC, COALESCE(p.activated_at, p.prepared_at) DESC`,
    ));
  } catch (e) { next(e); }
});

adminRouter.delete('/shelly/inventory/:id', requireWrite, async (req, res, next) => {
  try {
    await query('DELETE FROM prepared_devices WHERE id = ?', [req.params.id]);
    await audit(req, 'delete', 'prepared_device', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Everything about one unit — DB state, connectivity edges, reboots, health
// snapshot, live RPCs (services/device-inspect.js). Same payload the
// impersonation "eye" shows in the user panel.
adminRouter.get('/devices/:id/inspect', requireSuperadmin, async (req, res, next) => {
  try {
    const { inspectDevice } = await import('../../services/device-inspect.js');
    res.json(await inspectDevice(Number(req.params.id)));
  } catch (e) { next(e); }
});

// Offline-device diagnosis: broker-log + ping evidence → a Hebrew verdict
// (filter block vs. power/internet outage at the customer's home).
adminRouter.get('/devices/:id/diagnosis', async (req, res, next) => {
  try {
    const { diagnoseDevice } = await import('../../services/device-diagnosis.js');
    res.json(await diagnoseDevice(Number(req.params.id)));
  } catch (e) { next(e); }
});

// Connectivity timeline (online/offline edges with outage lengths) for the diagnosis modal.
adminRouter.get('/devices/:id/connectivity', async (req, res, next) => {
  try {
    const { connectivityTimeline } = await import('../../services/device-diagnosis.js');
    res.json(await connectivityTimeline(Number(req.params.id), { limit: req.query.limit }));
  } catch (e) { next(e); }
});

// Move a device (relays + schedules ride along) to another user.
// The channel/code proposal the transfer modal shows (registration-style list).
adminRouter.get('/devices/:id/transfer-preview', async (req, res, next) => {
  try {
    res.json(await transferPreview(Number(req.params.id), Number(req.query.user_id)));
  } catch (e) { next(e); }
});

adminRouter.post('/devices/:id/transfer', requireWrite, async (req, res, next) => {
  try {
    const result = await transferDevice(Number(req.params.id), Number(req.body?.user_id), {
      actor: adminActor(req), codes: req.body?.codes && typeof req.body.codes === 'object' ? req.body.codes : null,
    });
    await audit(req, 'transfer', 'device', Number(req.params.id), {
      after: { user_id: Number(req.body?.user_id), reassigned: result.reassigned?.length ? result.reassigned : undefined },
    });
    res.json(result);
  } catch (e) { next(e); }
});

// Hardware swap: the physical unit died — replace it with a prepared stock unit of
// the SAME channel count, keeping every channel, IVR code, schedule and plan for
// the same owner. The config row is repointed onto the new MAC; the unit
// provisions itself on its next hello.
adminRouter.get('/devices/:id/replacement-stock', async (req, res, next) => {
  try {
    res.json(await replacementCandidates(Number(req.params.id)));
  } catch (e) { next(e); }
});

adminRouter.post('/devices/:id/replace-hardware', requireWrite, async (req, res, next) => {
  try {
    const result = await replaceHardware(Number(req.params.id), { mac: req.body?.mac, note: req.body?.note, actor: adminActor(req) });
    await audit(req, 'replace_hardware', 'device', Number(req.params.id), {
      after: { from_uid: result.from_uid, to_uid: result.to_uid, model: result.model },
    });
    res.json(result);
  } catch (e) { next(e); }
});

// Full service history of a device, by physical unit (owner, install/replace
// dates, the errors & warnings each unit raised in the field).
adminRouter.get('/devices/:id/unit-history', async (req, res, next) => {
  try {
    res.json(await deviceUnitHistory(Number(req.params.id)));
  } catch (e) { next(e); }
});

// A broken unit was repaired — return it to real 'prepared' stock.
adminRouter.post('/shelly/inventory/:id/reusable', requireWrite, async (req, res, next) => {
  try {
    const result = await markPreparedReusable(Number(req.params.id), { actor: adminActor(req) });
    await audit(req, 'mark_reusable', 'prepared_device', Number(req.params.id), { after: { mac: result.mac } });
    res.json(result);
  } catch (e) { next(e); }
});

// ── relays (channel mapping is admin/install-time only) ──
adminRouter.post('/devices/:id/relays', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await adminCreateRelay({
      deviceId: Number(req.params.id), relay_no: b.relay_no, name: b.name,
      ivr_digit: b.ivr_digit, sort_order: b.sort_order ?? 0, boot_behavior: b.boot_behavior ?? 'schedule',
      actor: adminActor(req),
    });
    await audit(req, 'create', 'relay', result.id, { after: b });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

adminRouter.patch('/relays/:id', requireWrite, async (req, res, next) => {
  try {
    await patchRelay({ userId: null, relayId: Number(req.params.id), patch: req.body || {}, force: req.query.force === 'true', actor: adminActor(req) });
    await audit(req, 'update', 'relay', Number(req.params.id), { after: req.body });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.delete('/relays/:id', requireWrite, async (req, res, next) => {
  try {
    await adminDeleteRelay(Number(req.params.id), { actor: adminActor(req) }); // soft [D38]
    await audit(req, 'delete', 'relay', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── monitoring ──
adminRouter.get('/monitoring', async (req, res, next) => {
  try {
    // Disabled/removed devices are expected to be offline — only enabled ones count;
    // simulated demo devices are never real hardware, so they are left out too.
    const [[online], [total], [pending], [failed24]] = await Promise.all([
      query("SELECT COUNT(*) AS n FROM devices WHERE is_online = TRUE AND is_enabled = TRUE AND device_type <> 'demo'"),
      query("SELECT COUNT(*) AS n FROM devices WHERE is_enabled = TRUE AND device_type <> 'demo'"),
      query("SELECT COUNT(*) AS n FROM commands WHERE status IN ('pending','sent')"),
      query("SELECT COUNT(*) AS n FROM commands WHERE status = 'failed' AND requested_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR"),
    ]);
    const syncErrors = await query(
      `SELECT d.id, CONCAT(u.full_name, ' — ', d.name) AS name, d.device_uid, d.sync_error,
              d.schedule_version, d.device_ack_version
       FROM devices d JOIN users u ON u.id = d.user_id
       WHERE d.sync_status = 'error' AND d.is_enabled = TRUE`,
    );
    res.json({
      devices_online: online.n, devices_total: total.n,
      commands_pending: pending.n, commands_failed_24h: failed24.n,
      sync_errors: syncErrors,
      auth_failures_24h: await recentFailureCount(24),
      broker_ok: brokerConnected(),
      health: healthSnapshot(),
    });
  } catch (e) { next(e); }
});

// Commands list behind the monitoring stat tiles. status=pending → pending|sent;
// status=failed → failed within 24h (matches the monitoring counters).
adminRouter.get('/commands', async (req, res, next) => {
  try {
    const cond = [];
    if (req.query.status === 'pending') cond.push("c.status IN ('pending','sent')");
    else if (req.query.status === 'failed') cond.push("c.status = 'failed' AND c.requested_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR");
    res.json(await query(
      `SELECT c.id, c.action, c.source, c.status, c.fail_reason, c.verify, c.verify_ma, c.requested_at, c.acked_at,
              r.name AS relay_name, d.name AS device_name, u.full_name AS owner_name
       FROM commands c
       JOIN relays r ON r.id = c.relay_id
       JOIN devices d ON d.id = r.device_id
       JOIN users u ON u.id = d.user_id
       ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''}
       ORDER BY c.id DESC LIMIT 200`,
    ));
  } catch (e) { next(e); }
});

// Merged commands + call_logs across all users; every query param optional —
// user_id, device_id, type (cmd|call), source, action, status, outcome, phone,
// from, to, limit, cursor. See getAdminHistory for the narrowing rules.
adminRouter.get('/history', async (req, res, next) => {
  try {
    res.json(await getAdminHistory(req.query));
  } catch (e) { next(e); }
});

// ── period close (סגירת תקופה): what is missing before a VAT period is reported ──
adminRouter.get('/finance/period-close', async (req, res, next) => {
  try { res.json(await getPeriodClose({ from: req.query.from, to: req.query.to })); } catch (e) { next(e); }
});

// ── supplier invoices (חשבוניות ספקים): the invoices the company receives ──
// Under /finance, so superadmin-only like the ledger. Registered BEFORE the ledger's
// own /finance/:id routes.
adminRouter.get('/finance/invoices', async (req, res, next) => {
  try {
    const q = req.query;
    res.json(await listInvoices({ from: q.from, to: q.to, status: q.status, sumit: q.sumit, paid: q.paid, category: q.category, q: q.q, deleted: q.deleted === '1' }));
  } catch (e) { next(e); }
});
// The file itself: raw bytes in the body, the original name in ?name=.
adminRouter.post('/finance/invoices/upload', requireWrite, raw({ type: () => true, limit: '11mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw errors.validation('הקובץ לא התקבל — נסו להעלות שוב');
    const r = await uploadInvoice({ bytes: req.body, name: req.query?.name, actor: adminActor(req) });
    await audit(req, 'supplier_invoice.upload', 'supplier_invoice', r.id, { after: { file: r.merged ? r.merged_file : r.file_name, read: r.ai_status, attached_to_existing: Boolean(r.merged) } });
    res.status(201).json(r);
  } catch (e) { next(e); }
});
adminRouter.get('/finance/invoices/:id/file', async (req, res, next) => {
  try {
    const r = await getInvoice(req.params.id);
    const f = await readInvoiceFileNo(r, Number(req.query.f) || 0); // ?f= the file's number in r.files (0 = the first)
    res.set('Content-Type', f.mime);
    res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.set('Cache-Control', 'private, no-store');
    res.send(f.bytes);
  } catch (e) { next(e); }
});
// One invoice in full — with the list of its files.
adminRouter.get('/finance/invoices/:id', async (req, res, next) => {
  try { res.json(await getInvoice(req.params.id)); } catch (e) { next(e); }
});
adminRouter.post('/finance/invoices/:id/read', requireWrite, async (req, res, next) => {
  try { res.json(await readInvoice(req.params.id, adminActor(req))); } catch (e) { next(e); }
});
adminRouter.patch('/finance/invoices/:id', requireWrite, async (req, res, next) => {
  try {
    const r = await updateInvoice(req.params.id, req.body || {}, adminActor(req));
    await audit(req, 'supplier_invoice.update', 'supplier_invoice', r.id, { after: req.body });
    res.json(r);
  } catch (e) { next(e); }
});
adminRouter.post('/finance/invoices/:id/approve', requireWrite, async (req, res, next) => {
  try {
    const out = await approveInvoice(req.params.id, req.body || {}, adminActor(req));
    await audit(req, 'supplier_invoice.approve', 'supplier_invoice', out.invoice.id, { after: { supplier: out.invoice.supplier_name, number: out.invoice.invoice_number, amount: out.invoice.amount, sumit: out.sumit } });
    res.json(out);
  } catch (e) { next(e); }
});
adminRouter.post('/finance/invoices/:id/send', requireWrite, async (req, res, next) => {
  try {
    const out = await sendToSumit(req.params.id, adminActor(req));
    await audit(req, 'supplier_invoice.send', 'supplier_invoice', Number(req.params.id), { after: { sumit: out.sumit } });
    res.json({ invoice: await getInvoice(req.params.id), ...out });
  } catch (e) { next(e); }
});
adminRouter.delete('/finance/invoices/:id', requireWrite, async (req, res, next) => {
  try {
    const out = await deleteInvoice(req.params.id, adminActor(req));
    await audit(req, 'supplier_invoice.delete', 'supplier_invoice', Number(req.params.id));
    res.json({ ok: true, ...out });
  } catch (e) { next(e); }
});
adminRouter.post('/finance/invoices/:id/restore', requireWrite, async (req, res, next) => {
  try {
    await restoreInvoice(req.params.id, adminActor(req));
    await audit(req, 'supplier_invoice.restore', 'supplier_invoice', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── finance ledger (incomes/expenses, one-time or recurring) ──
adminRouter.get('/finance', async (req, res, next) => {
  try {
    const data = await getFinance({
      from: req.query.from, to: req.query.to,
      kind: req.query.kind, category: req.query.category,
      recurrence: req.query.recurrence, adminId: req.query.admin_id, q: req.query.q,
    });
    res.json({ ...data, me: req.auth.adminId });
  } catch (e) { next(e); }
});

adminRouter.post('/finance', requireWrite, async (req, res, next) => {
  try {
    const r = await createFinanceEntry(req.body || {});
    await audit(req, 'finance.create', 'finance_entry', r.id, req.body);
    res.status(201).json(r);
  } catch (e) { next(e); }
});

adminRouter.patch('/finance/:id', requireWrite, async (req, res, next) => {
  try {
    await updateFinanceEntry(req.params.id, req.body || {});
    await audit(req, 'finance.update', 'finance_entry', Number(req.params.id), req.body);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Soft delete + restore — removals must stay restorable [see remove-disable convention].
adminRouter.delete('/finance/:id', requireWrite, async (req, res, next) => {
  try {
    await softDeleteFinanceEntry(req.params.id);
    await audit(req, 'finance.delete', 'finance_entry', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.post('/finance/:id/restore', requireWrite, async (req, res, next) => {
  try {
    await restoreFinanceEntry(req.params.id);
    await audit(req, 'finance.restore', 'finance_entry', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Live provider balances: real Yemot units left on the line + real Anthropic
// month-to-date spend, fetched from the providers (5-min cache; ?refresh=1 busts).
adminRouter.get('/billing/balances', async (req, res, next) => {
  try {
    const { getLiveBalances } = await import('../../services/billing.js');
    res.json(await getLiveBalances({ force: req.query.refresh === '1' }));
  } catch (e) { next(e); }
});

// The admin typed in the CURRENT Anthropic credit balance (read off the console
// billing page); real spend after this moment is subtracted live from it.
adminRouter.put('/billing/anthropic-balance', requireWrite, async (req, res, next) => {
  try {
    const usd = Number(req.body?.usd);
    if (!Number.isFinite(usd) || usd < 0 || usd > 1e6) {
      throw errors.validation('יתרה לא תקינה — נדרש מספר בדולרים', { usd: 'number' });
    }
    const { setAnthropicBalance } = await import('../../services/billing.js');
    await setAnthropicBalance(usd);
    await audit(req, 'update', 'anthropic_balance', null, { after: { usd } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Per-voice-order cost table: Yemot STT charges (live from their API) matched to
// Anthropic usage rows. from/to are optional UTC bounds, same as /call-logs.
// Every question a customer asked the support bot (site help wizard or
// WhatsApp), with the answer it gave, whether it declined, whether a ticket
// followed, and what the call cost. Read-only.
adminRouter.get('/help-chats', async (req, res, next) => {
  try {
    res.json(await listHelpChats({
      from: req.query.from, to: req.query.to, userId: req.query.user_id,
      source: req.query.source, answered: req.query.answered, q: req.query.q,
    }));
  } catch (e) { next(e); }
});

adminRouter.get('/voice-costs', async (req, res, next) => {
  try {
    res.json(await getVoiceCosts({
      from: req.query.from, to: req.query.to,
      userId: req.query.user_id, phone: req.query.phone, q: req.query.q,
      source: req.query.source, kind: req.query.kind,
    }));
  } catch (e) { next(e); }
});

// Units→ILS conversion rate ("X Yemot units = Y shekels", both sides editable)
// from the voice-costs page. Effective-dated: the change prices orders from now
// on; rows before it keep the rate that was in force at their time.
adminRouter.put('/voice-costs/rate', requireWrite, async (req, res, next) => {
  try {
    const kind = RATE_KINDS.includes(req.body?.kind) ? req.body.kind : 'yemot_units';
    const units = kind === 'usd' ? 1 : Number(req.body?.units);
    const ils = Number(req.body?.ils);
    if (!Number.isFinite(units) || units <= 0 || units > 1e6
      || !Number.isFinite(ils) || ils <= 0 || ils > 1e6) {
      throw errors.validation('תעריף לא תקין — כמות יחידות ומחיר בש״ח חייבים להיות מספרים חיוביים', { rate: 'invalid' });
    }
    await addRate({ kind, units, ils });
    await audit(req, 'update', 'voice_costs_rate', null, { after: { kind, units, ils } });
    res.json({ ok: true, rate: { kind, units, ils } });
  } catch (e) { next(e); }
});

adminRouter.get('/call-logs', async (req, res, next) => {
  try {
    const cond = [];
    const params = [];
    if (req.query.phone) { cond.push('cl.phone = ?'); params.push(normalizePhone(req.query.phone)); }
    if (req.query.user_id) { cond.push('cl.user_id = ?'); params.push(Number(req.query.user_id)); }
    if (req.query.from) { cond.push('cl.started_at >= ?'); params.push(req.query.from); }
    if (req.query.to) { cond.push('cl.started_at <= ?'); params.push(req.query.to); }
    // user_name: who the caller was identified as (NULL for unregistered callers).
    res.json(await query(
      `SELECT cl.*, u.full_name AS user_name
       FROM call_logs cl LEFT JOIN users u ON u.id = cl.user_id
       ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''} ORDER BY cl.id DESC LIMIT 500`,
      params,
    ));
  } catch (e) { next(e); }
});

// ── WhatsApp: every message in and out (whatsapp_messages), for the
// conversations page. Filters: time window, user, phone/text search,
// direction, status. Counts + per-day in/out feed the tiles and the chart.
adminRouter.get('/whatsapp', async (req, res, next) => {
  try {
    const cond = ['1=1'];
    const params = [];
    if (req.query.from) { cond.push('m.created_at >= ?'); params.push(String(req.query.from)); }
    if (req.query.to) { cond.push('m.created_at <= ?'); params.push(String(req.query.to)); }
    if (req.query.user_id) { cond.push('m.user_id = ?'); params.push(Number(req.query.user_id)); }
    if (['in', 'out'].includes(String(req.query.direction))) { cond.push('m.direction = ?'); params.push(String(req.query.direction)); }
    if (req.query.status) { cond.push('m.status = ?'); params.push(String(req.query.status).slice(0, 20)); }
    if (req.query.phone) { cond.push('m.phone = ?'); params.push(normalizePhone(req.query.phone)); }
    if (req.query.q) {
      const raw = String(req.query.q);
      const like = `%${raw}%`;
      cond.push('(m.body LIKE ? OR m.phone LIKE ? OR u.full_name LIKE ?)');
      params.push(like, `%${normalizePhone(raw) || raw}%`, like);
    }
    const where = cond.join(' AND ');
    const from = 'FROM whatsapp_messages m LEFT JOIN users u ON u.id = m.user_id';
    const day = localDayExpr(req, 'm.created_at');
    const [rows, [counts], byDay, [tickets]] = await Promise.all([
      query(`SELECT m.id, m.wa_message_id, m.phone, m.user_id, m.direction, m.kind, m.body, m.status, m.error, m.created_at,
                    u.full_name AS user_name
               ${from} WHERE ${where} ORDER BY m.id DESC LIMIT 1000`, params),
      query(`SELECT COUNT(DISTINCT m.phone) AS phones, SUM(m.direction = 'in') AS \`in\`, SUM(m.direction = 'out') AS \`out\`,
                    SUM(m.status = 'failed') AS failed
               ${from} WHERE ${where}`, params),
      query(`SELECT DATE_FORMAT(${day.expr}, '%Y-%m-%d') AS d, m.direction, COUNT(*) AS n ${from} WHERE ${where} GROUP BY 1, 2 ORDER BY 1`, [...day.params, ...params]),
      query(`SELECT COUNT(*) AS n FROM support_messages s WHERE s.source = 'whatsapp' AND s.deleted_at IS NULL
               ${req.query.from ? 'AND s.created_at >= ?' : ''} ${req.query.to ? 'AND s.created_at <= ?' : ''}`,
      [req.query.from, req.query.to].filter(Boolean).map(String)),
    ]);
    res.json({
      rows,
      counts: { phones: Number(counts.phones || 0), in: Number(counts.in || 0), out: Number(counts.out || 0), failed: Number(counts.failed || 0), tickets: Number(tickets.n || 0) },
      byDay: byDay.map((r) => ({ d: dayKey(r.d), direction: r.direction, n: Number(r.n) })),
    });
  } catch (e) { next(e); }
});


// ── Emails: every message the system sent (email_log, services/email.js), for
// the אימיילים page. Filters: time window, kind, status, user, free text over
// recipient/subject/body/name. The recipient's account is resolved through
// user_emails when the sender did not know it (login codes).
adminRouter.get('/emails', async (req, res, next) => {
  try {
    const cond = ['1=1'];
    const params = [];
    if (req.query.from) { cond.push('l.created_at >= ?'); params.push(String(req.query.from)); }
    if (req.query.to) { cond.push('l.created_at <= ?'); params.push(String(req.query.to)); }
    if (req.query.kind) { cond.push('l.kind = ?'); params.push(String(req.query.kind).slice(0, 20)); }
    if (req.query.status) { cond.push('l.status = ?'); params.push(String(req.query.status).slice(0, 10)); }
    // 'undelivered' = what the "לא נמסרו" tile counts (bounced + complained).
    if (req.query.event === 'undelivered') cond.push("l.last_event IN ('bounced','complained')");
    else if (req.query.event) { cond.push('l.last_event = ?'); params.push(String(req.query.event).slice(0, 40)); }
    const userId = idParam(req.query.user_id);
    if (userId) { cond.push('u.id = ?'); params.push(userId); }
    if (req.query.q) {
      const like = `%${String(req.query.q)}%`;
      cond.push('(l.to_email LIKE ? OR l.subject LIKE ? OR l.body LIKE ? OR u.full_name LIKE ? OR a.name LIKE ?)');
      params.push(like, like, like, like, like);
    }
    const where = cond.join(' AND ');
    const from = `FROM email_log l
      LEFT JOIN users u ON u.id = COALESCE(l.user_id,
        (SELECT ue.user_id FROM user_emails ue WHERE ue.email = l.to_email AND ue.deleted_at IS NULL ORDER BY ue.is_primary DESC, ue.id LIMIT 1))
      LEFT JOIN admins a ON a.id = COALESCE(l.admin_id, (SELECT a2.id FROM admins a2 WHERE a2.email = l.to_email LIMIT 1))`;
    const day = localDayExpr(req, 'l.created_at');
    const [rows, [counts], byKind, byDay] = await Promise.all([
      // The list carries a body preview only; the full body comes with GET /emails/:id on expand.
      query(`SELECT l.id, l.kind, l.to_email, l.from_email, l.subject, LEFT(l.body, 160) AS body_preview, l.ref, l.provider, l.provider_id, l.status, l.error,
                    l.duration_ms, l.last_event, l.event_checked_at, l.created_at,
                    u.id AS user_id, u.full_name AS user_name, a.id AS admin_id, a.name AS admin_name
               ${from} WHERE ${where} ORDER BY l.id DESC LIMIT 1000`, params),
      query(`SELECT COUNT(*) AS total, SUM(l.status = 'sent') AS sent, SUM(l.status = 'failed') AS failed, SUM(l.status = 'dev') AS dev,
                    COUNT(DISTINCT l.to_email) AS recipients,
                    SUM(l.last_event IN ('bounced','complained')) AS undelivered
               ${from} WHERE ${where}`, params),
      query(`SELECT l.kind, COUNT(*) AS n, SUM(l.status = 'failed') AS failed ${from} WHERE ${where} GROUP BY l.kind ORDER BY n DESC`, params),
      query(`SELECT DATE_FORMAT(${day.expr}, '%Y-%m-%d') AS d, l.status, COUNT(*) AS n ${from} WHERE ${where} GROUP BY 1, 2 ORDER BY 1`,
        [...day.params, ...params]),
    ]);
    res.json({
      rows,
      counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v || 0)])),
      byKind: byKind.map((r) => ({ kind: r.kind, n: Number(r.n), failed: Number(r.failed || 0) })),
      byDay: byDay.map((r) => ({ d: dayKey(r.d), status: r.status, n: Number(r.n) })),
    });
  } catch (e) { next(e); }
});

// How many users a broadcast would reach (distinct emails) — for the confirm dialog.
adminRouter.get('/emails/broadcast-count', requireSuperadmin, async (req, res, next) => {
  try { res.json({ count: await broadcastRecipientCount() }); } catch (e) { next(e); }
});

// Compose + send an email to one user or to EVERY user, from the Zimna sender
// (setting email.broadcast_from, default "זימנא <noreply@zimna.co.il>"). Superadmin
// only; audited. A broadcast runs in the BACKGROUND — the response returns at once
// and each send lands in the email log. ⚠️ the sender domain must be verified in
// Resend or every send fails.
adminRouter.post('/emails/send', requireSuperadmin, async (req, res, next) => {
  try {
    const subject = String(req.body?.subject || '').trim();
    const bodyHtml = String(req.body?.html || '').trim();
    const text = htmlToText(bodyHtml); // plain-text fallback + what the log stores
    const to = req.body?.to; // 'all' | <userId>
    if (!subject || !text) throw errors.validation('נושא ותוכן נדרשים');
    const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
    // Absolute origin the recipient can reach, so the logo/images load. Default to
    // the host that served this request (prod → kosher-teltech.com, dev → dev.…).
    const assetBase = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    const html = buildEmailHtml(bodyHtml, { assetBase });
    const attachments = resolveAttachments(req.body?.attachments); // stored ids → {filename, content}
    const adminId = req.auth?.adminId ?? null;
    if (to === 'all') {
      const count = await broadcastRecipientCount();
      audit(req, 'email_broadcast', 'email', null, { subject, count, attachments: attachments.length });
      sendBroadcast({ subject, text, html, from, adminId, attachments }).catch((e) => console.error('broadcast:', e.message));
      return res.status(202).json({ started: true, total: count });
    }
    const [u] = await query('SELECT id, email FROM users WHERE id = ?', [Number(to)]);
    if (!u?.email) throw errors.validation('למשתמש זה אין כתובת אימייל');
    await sendEmail({ to: u.email, subject, text, html, kind: 'broadcast', userId: u.id, adminId, from, attachments });
    audit(req, 'email_user', 'email', u.id, { subject, email: u.email });
    res.status(201).json({ sent: 1, to: u.email });
  } catch (e) { next(e); }
});

// Render a composed email exactly as it will be sent (shell + signature) — for the
// "תצוגה מקדימה" new-tab preview. Returns the full email HTML + the sender/subject.
adminRouter.post('/emails/preview', requireSuperadmin, async (req, res, next) => {
  try {
    const subject = String(req.body?.subject || '').trim();
    const bodyHtml = String(req.body?.html || '').trim();
    const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
    const assetBase = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    const attachments = (Array.isArray(req.body?.attachments) ? req.body.attachments : []).map((s) => String(s).slice(0, 200));
    res.json({ html: buildEmailHtml(bodyHtml, { assetBase }), from, subject, attachments });
  } catch (e) { next(e); }
});

// Upload a picture to embed in a composed email → returns its public URL.
adminRouter.post('/emails/image', requireSuperadmin, raw({ type: () => true, limit: '5mb' }), async (req, res, next) => {
  try {
    if (!Buffer.isBuffer(req.body)) throw errors.validation('התמונה לא התקבלה — נסו שוב');
    const name = saveEmailImage(req.body);
    const base = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    res.status(201).json({ url: `${base}/email-images/${name}` });
  } catch (e) { next(e); }
});

// Attach a FILE to a composed email (any type). The raw bytes are the body; the
// original name rides in ?name=. Returns a stored id the send form holds and sends
// back — the file itself is never served publicly, only re-read at send time.
adminRouter.post('/emails/attachment', requireSuperadmin, raw({ type: () => true, limit: '10mb' }), async (req, res, next) => {
  try {
    // The global JSON parser runs first: a body sent as application/json never reaches
    // raw() as bytes. The panel uploads as octet-stream; anything else is refused here.
    if (!Buffer.isBuffer(req.body)) throw errors.validation('הקובץ לא התקבל — נסו לצרף שוב');
    const att = saveEmailAttachment(req.body, req.query?.name);
    res.status(201).json(att); // { id, filename, size }
  } catch (e) { next(e); }
});

// One message in full (the body as sent) — fetched when a row is expanded.
adminRouter.get('/emails/:id', async (req, res, next) => {
  try {
    const [row] = await query('SELECT id, body FROM email_log WHERE id = ?', [Number(req.params.id)]);
    if (!row) throw errors.notFound();
    res.json(row);
  } catch (e) { next(e); }
});

// Ask Resend what became of one message (delivered / bounced / …) and cache it
// on the row. A write (and an outbound call with the production key) → write role.
adminRouter.post('/emails/:id/refresh', requireWrite, async (req, res, next) => {
  try {
    const { refreshEmailEvent } = await import('../../services/email.js');
    const out = await refreshEmailEvent(Number(req.params.id));
    await audit(req, 'refresh', 'email', Number(req.params.id), { after: { last_event: out.last_event ?? null } });
    res.json(out);
  } catch (e) { next(e); }
});

// ── schedules (any user's; same soft-delete path [D37]) ──
adminRouter.get('/schedules', async (req, res, next) => {
  try {
    res.json(await listSchedules({ userId: req.query.user_id ? Number(req.query.user_id) : null }));
  } catch (e) { next(e); }
});

adminRouter.post('/schedules', requireWrite, async (req, res, next) => {
  try {
    const b = req.body || {};
    const result = await createSchedule({
      userId: null, actingUserId: null, actor: adminActor(req),
      relayId: Number(b.relay_id), createdVia: 'admin',
      repeat_type: b.repeat_type || 'weekly', holidays: b.holidays ?? null,
      excl_type: b.excl_type ?? null, excl_holidays: b.excl_holidays ?? null, excl_days: b.excl_days ?? null,
      excl_calendar: b.excl_calendar ?? null, excl_date: b.excl_date ?? null, excl_end_date: b.excl_end_date ?? null,
      excl_heb_day: b.excl_heb_day ?? null, excl_heb_month: b.excl_heb_month ?? null,
      excl_end_heb_day: b.excl_end_heb_day ?? null, excl_end_heb_month: b.excl_end_heb_month ?? null,
      annual_date: b.annual_date ?? null, annual_end_date: b.annual_end_date ?? null, annual_calendar: b.annual_calendar ?? null,
      annual_heb_day: b.annual_heb_day ?? null, annual_heb_month: b.annual_heb_month ?? null,
      annual_end_heb_day: b.annual_end_heb_day ?? null, annual_end_heb_month: b.annual_end_heb_month ?? null,
      once_heb_day: b.once_heb_day ?? null, once_heb_month: b.once_heb_month ?? null,
      on_day_of_week: b.on_day_of_week ?? null, on_time: b.on_time,
      on_anchor: b.on_anchor ?? 'clock', on_offset_min: b.on_offset_min ?? 0,
      off_day_of_week: b.off_day_of_week ?? null, off_time: b.off_time,
      off_anchor: b.off_anchor ?? 'clock', off_offset_min: b.off_offset_min ?? 0,
      on_date: b.on_date ?? null, off_date: b.off_date ?? null,
    });
    await audit(req, 'create', 'schedule', result.id, { after: b });
    res.status(201).json(result);
  } catch (e) { next(e); }
});

adminRouter.patch('/schedules/:id', requireWrite, async (req, res, next) => {
  try {
    await updateSchedule({ userId: null, scheduleId: Number(req.params.id), patch: req.body || {}, actor: adminActor(req) });
    await audit(req, 'update', 'schedule', Number(req.params.id), { after: req.body });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.delete('/schedules/:id', requireWrite, async (req, res, next) => {
  try {
    await deleteSchedule({ userId: null, scheduleId: Number(req.params.id), actor: adminActor(req) });
    await audit(req, 'delete', 'schedule', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── IVR recordings (Yemot prompt audio) — list, re-record from edited text, play ──
adminRouter.get('/recordings', async (req, res, next) => {
  try { res.json(await listRecordings()); } catch (e) { next(e); }
});

// Step 1: generate a PENDING recording (nothing reaches the live line yet).
adminRouter.post('/recordings/:key/generate', requireSuperadmin, async (req, res, next) => {
  try {
    res.json(await generateRecording(req.params.key, req.body || {}));
  } catch (e) { next(e); }
});

// Step 1 (alternative): the admin's own microphone recording becomes the pending
// take — raw browser audio in the body (webm/ogg/mp4), converted server-side.
adminRouter.post('/recordings/:key/pending-from-upload', requireSuperadmin,
  raw({ type: () => true, limit: '20mb' }),
  async (req, res, next) => {
    try {
      res.json(savePendingFromUpload(req.params.key, req.body, { text: req.query.text }));
    } catch (e) { next(e); }
  });

// Listen to the pending recording before deciding.
adminRouter.get('/recordings/:key/preview-audio', async (req, res, next) => {
  try {
    const buf = fetchPendingAudio(req.params.key);
    res.set('Content-Type', 'audio/wav');
    res.send(buf);
  } catch (e) { next(e); }
});

// Step 2: approved — push the pending recording to Yemot.
adminRouter.post('/recordings/:key/upload', requireSuperadmin, async (req, res, next) => {
  try {
    const out = await uploadPendingRecording(req.params.key, { text: req.body?.text });
    await audit(req, 'regenerate', 'ivr_recording', null, { key: out.key, text: out.text, voice: out.voice });
    res.json(out);
  } catch (e) { next(e); }
});

// Approve all drafts at once (the UI confirms first).
adminRouter.post('/recordings/upload-all', requireSuperadmin, async (req, res, next) => {
  try {
    const results = await uploadAllPending();
    await audit(req, 'upload_all', 'ivr_recording', null, {
      uploaded: results.filter((r) => r.ok).map((r) => r.key),
      failed: results.filter((r) => !r.ok).map((r) => r.key),
    });
    res.json({ results });
  } catch (e) { next(e); }
});

// Reject ALL drafts without touching the live line.
adminRouter.post('/recordings/discard-all', requireSuperadmin, async (req, res, next) => {
  try {
    const out = discardAllPending();
    await audit(req, 'discard_all_drafts', 'ivr_recording', null, { removed: out.removed });
    res.json(out);
  } catch (e) { next(e); }
});

// Reject a draft without touching the live line.
adminRouter.delete('/recordings/:key/pending', requireSuperadmin, async (req, res, next) => {
  try {
    res.json(discardPending(req.params.key));
    await audit(req, 'discard_draft', 'ivr_recording', null, { key: req.params.key });
  } catch (e) { next(e); }
});

// Undo: swap back to the previous live version (the replaced one becomes the
// new backup, so undo-of-undo toggles between the two).
adminRouter.post('/recordings/:key/undo', requireSuperadmin, async (req, res, next) => {
  try {
    const out = await undoLastUpload(req.params.key);
    await audit(req, 'undo', 'ivr_recording', null, { key: out.key });
    res.json(out);
  } catch (e) { next(e); }
});

// Save just the prompt's text (no new audio) — the generation source + display.
adminRouter.post('/recordings/:key/text', requireSuperadmin, async (req, res, next) => {
  try {
    const out = await saveRecordingText(req.params.key, req.body?.text);
    await audit(req, 'edit_text', 'ivr_recording', null, { key: out.key, text: out.text });
    res.json(out);
  } catch (e) { next(e); }
});

// Promote a dev-only recording to production (replaces the live Yemot file).
adminRouter.post('/recordings/:key/publish', requireSuperadmin, async (req, res, next) => {
  try {
    const out = await publishDevToProd(req.params.key, { adminId: req.auth.adminId });
    await audit(req, 'publish_to_prod', 'ivr_recording', null, { key: out.key, text: out.text, voice: out.voice });
    res.json(out);
  } catch (e) { next(e); }
});

// Promote every dev override to production at once (the UI confirms first).
adminRouter.post('/recordings/publish-all', requireSuperadmin, async (req, res, next) => {
  try {
    const results = await publishAllDevToProd({ adminId: req.auth.adminId });
    await audit(req, 'publish_all', 'ivr_recording', null, {
      published: results.filter((r) => r.ok).map((r) => r.key),
      failed: results.filter((r) => !r.ok).map((r) => r.key),
    });
    res.json({ results });
  } catch (e) { next(e); }
});

// Drop the dev-only override — the dev line falls back to the live recording.
adminRouter.delete('/recordings/:key/dev', requireSuperadmin, async (req, res, next) => {
  try {
    const out = await discardDevOverride(req.params.key);
    await audit(req, 'discard_dev', 'ivr_recording', null, { key: out.key });
    res.json(out);
  } catch (e) { next(e); }
});

// Soft "delete" a recording out of the library (and restore it). A retired prompt
// no call flow plays can be tucked into the hidden section; the audio and settings
// are untouched, so unhiding brings it straight back.
adminRouter.post('/recordings/:key/hide', requireSuperadmin, async (req, res, next) => {
  try {
    const hidden = req.body?.hidden !== false; // default: hide
    const out = await setRecordingHidden(req.params.key, hidden);
    await audit(req, hidden ? 'hide' : 'unhide', 'ivr_recording', null, { key: out.key });
    res.json(out);
  } catch (e) { next(e); }
});

adminRouter.get('/recordings/:key/audio', async (req, res, next) => {
  try {
    const buf = await fetchRecordingAudio(req.params.key);
    res.set('Content-Type', 'audio/wav');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) { next(e); }
});

// ── settings / admins / audit (superadmin only where noted) ──
adminRouter.get('/settings', requireSuperadmin, async (req, res, next) => {
  try { res.json(await listSettings()); } catch (e) { next(e); }
});

adminRouter.put('/settings', requireSuperadmin, async (req, res, next) => {
  try {
    await putSettings(req.body?.settings || []);
    await audit(req, 'update', 'settings', null, { after: req.body?.settings });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.get('/admins', async (req, res, next) => {
  try {
    res.json(await query('SELECT id, name, email, phone, role, is_active, last_login_at, created_at FROM admins ORDER BY id'));
  } catch (e) { next(e); }
});

// ── תורנות חירום: the on-call roster for the phone service menu's חירום transfer
// (services/emergencyOnCall.js). The default admin handles emergencies unless a
// day/time window reassigns them. Numbers come from the admins list (their saved
// phone), so there is nothing to mistype here. ──
adminRouter.get('/emergency-oncall', requireSuperadmin, async (req, res, next) => {
  try {
    let windows = [];
    try { const w = JSON.parse((await getSetting('ivr.emergency_windows')) || '[]'); windows = Array.isArray(w) ? w : []; } catch { windows = []; }
    res.json({
      default_admin: Number(await getSetting('ivr.emergency_default_admin')) || null,
      ring_seconds: Math.min(120, Math.max(5, Number(await getSetting('ivr.emergency_ring_seconds', '25')) || 25)),
      windows,
      // Active admins that can be put on call — only those with a phone can be rung.
      admins: await query('SELECT id, name, phone, email FROM admins WHERE is_active = TRUE ORDER BY name'),
    });
  } catch (e) { next(e); }
});
adminRouter.put('/emergency-oncall', requireSuperadmin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const activeIds = new Set((await query('SELECT id FROM admins WHERE is_active = TRUE')).map((r) => Number(r.id)));
    const defAdmin = Number(b.default_admin) || null;
    if (defAdmin && !activeIds.has(defAdmin)) throw errors.validation('מנהל ברירת המחדל אינו תקין');
    const ring = Math.min(120, Math.max(5, Number(b.ring_seconds) || 25));
    const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
    const windows = Array.isArray(b.windows) ? b.windows : [];
    const clean = windows.map((w) => {
      const adminId = Number(w.admin_id) || null;
      if (!adminId || !activeIds.has(adminId)) throw errors.validation('מנהל לא תקין בחלון תורנות');
      if (!HHMM.test(String(w.start)) || !HHMM.test(String(w.end))) throw errors.validation('שעה לא תקינה בחלון תורנות (HH:MM)');
      const type = w.type === 'once' ? 'once' : 'weekly';
      const row = { admin_id: adminId, start: String(w.start), end: String(w.end), type };
      if (type === 'once') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(w.date))) throw errors.validation('תאריך לא תקין בחלון תורנות');
        row.date = String(w.date);
      } else {
        const dow = Number(w.dow);
        if (!(dow >= 1 && dow <= 7)) throw errors.validation('יום לא תקין בחלון תורנות');
        row.dow = dow;
      }
      return row;
    });
    await putSettings([
      { setting_key: 'ivr.emergency_default_admin', setting_value: defAdmin ? String(defAdmin) : '' },
      { setting_key: 'ivr.emergency_ring_seconds', setting_value: String(ring) },
      { setting_key: 'ivr.emergency_windows', setting_value: JSON.stringify(clean) },
    ]);
    await audit(req, 'update', 'emergency_oncall', null, { after: { default_admin: defAdmin, ring_seconds: ring, windows: clean } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.post('/admins', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.email || !b.password || !b.name) throw errors.validation('name, email, password required');
    const result = await query(
      'INSERT INTO admins (name, email, password_hash, role) VALUES (?,?,?,?)',
      [b.name, b.email, bcryptHash(b.password), b.role === 'superadmin' ? 'superadmin' : 'support'],
    );
    await audit(req, 'create', 'admin', result.insertId, { after: { name: b.name, email: b.email, role: b.role } });
    res.status(201).json({ id: result.insertId });
  } catch (e) { next(e); }
});

adminRouter.patch('/admins/:id', async (req, res, next) => {
  try {
    // The row as it is now: the audit keeps `before` so the guardian's revert
    // link can put it back (monitor/guardian.js revertAdminChange).
    const [current] = await query('SELECT name, role, is_active, phone FROM admins WHERE id = ?', [Number(req.params.id)]);
    if (!current) throw errors.notFound();
    // Same whitelist as the create route — never forward a raw role string.
    const fields = {};
    if (req.body?.name !== undefined) fields.name = String(req.body.name).trim().slice(0, 100);
    if (req.body?.role !== undefined) fields.role = req.body.role === 'superadmin' ? 'superadmin' : 'support';
    if (req.body?.is_active !== undefined) fields.is_active = Boolean(req.body.is_active);
    // The admin's own phone: unlocks the admin assistant on WhatsApp and the phone (migration 87).
    if (req.body?.phone !== undefined) {
      const phone = req.body.phone ? normalizePhone(req.body.phone) : '';
      if (phone && !isValidIsraeliPhone(phone)) throw errors.validation('מספר טלפון לא תקין', { phone: '0XXXXXXXXX' });
      fields.phone = phone || null;
    }
    if (req.body?.password) fields.password_hash = bcryptHash(req.body.password);
    if (Object.keys(fields).length) {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      try {
        await query(`UPDATE admins SET ${sets} WHERE id = ?`, [...Object.values(fields), req.params.id]);
      } catch (e) {
        if (e?.code === 'ER_DUP_ENTRY') throw errors.conflict('CONFLICT', 'מספר הטלפון כבר רשום למנהל אחר');
        throw e;
      }
      invalidateSession('admin', Number(req.params.id)); // deactivation / re-role bites now, not in 60s
    }
    const before = Object.fromEntries(Object.keys(fields).filter((k) => k in current).map((k) => [k, current[k]]));
    await audit(req, 'update', 'admin', Number(req.params.id), { before, after: { ...fields, password_hash: undefined } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// System-wide action log: every change by any actor (admin / user / ivr / system).
// Rows carry the actor's name and the touched entity's CURRENT name + context
// (relay → its device, phone → its owner…) via LEFT JOINs, so the UI reads as
// sentences instead of ids. A deleted entity simply has no name (UI shows #id).
const AUDIT_FROM = `
  FROM audit_log a
  LEFT JOIN admins ad ON a.actor_type = 'admin' AND ad.id = a.actor_id
  LEFT JOIN users u ON a.actor_type IN ('user','ivr','whatsapp') AND u.id = a.actor_id
  LEFT JOIN users eu ON a.entity = 'user' AND eu.id = a.entity_id
  LEFT JOIN user_phones up ON a.entity = 'user_phone' AND up.id = a.entity_id
  LEFT JOIN users upu ON upu.id = up.user_id
  LEFT JOIN user_emails ue ON a.entity = 'user_email' AND ue.id = a.entity_id
  LEFT JOIN users ueu ON ueu.id = ue.user_id
  LEFT JOIN devices d ON a.entity = 'device' AND d.id = a.entity_id
  LEFT JOIN users du ON du.id = d.user_id
  LEFT JOIN relays r ON a.entity = 'relay' AND r.id = a.entity_id
  LEFT JOIN devices rd ON rd.id = r.device_id
  LEFT JOIN schedules s ON a.entity = 'schedule' AND s.id = a.entity_id
  LEFT JOIN relays sr ON sr.id = s.relay_id
  LEFT JOIN devices sd ON sd.id = sr.device_id
  LEFT JOIN admins ea ON a.entity = 'admin' AND ea.id = a.entity_id
  LEFT JOIN support_messages sm ON a.entity = 'support_message' AND sm.id = a.entity_id
  LEFT JOIN users su ON su.id = sm.user_id
  LEFT JOIN admin_tasks t ON a.entity = 'admin_task' AND t.id = a.entity_id
  LEFT JOIN crm_leads cl ON a.entity = 'crm_lead' AND cl.id = a.entity_id
  LEFT JOIN crm_orders co ON a.entity = 'crm_order' AND co.id = a.entity_id
  LEFT JOIN crm_leads col ON col.id = co.lead_id
  LEFT JOIN crm_payments cp ON a.entity = 'crm_payment' AND cp.id = a.entity_id
  LEFT JOIN crm_quotes cq ON a.entity = 'crm_quote' AND cq.id = a.entity_id
  LEFT JOIN crm_leads cql ON cql.id = cq.lead_id
  LEFT JOIN finance_entries fe ON a.entity = 'finance_entry' AND fe.id = a.entity_id
  LEFT JOIN installer_tokens it ON a.entity = 'installer_token' AND it.id = a.entity_id`;
const AUDIT_ACTOR_NAME = `CASE WHEN a.actor_type = 'admin' THEN ad.name
                               WHEN a.actor_type IN ('user','ivr','whatsapp') THEN u.full_name END`;
const AUDIT_ENTITY_NAME = `CASE a.entity
  WHEN 'user' THEN eu.full_name
  WHEN 'user_phone' THEN up.phone
  WHEN 'user_email' THEN ue.email
  WHEN 'device' THEN d.name
  WHEN 'relay' THEN r.name
  WHEN 'schedule' THEN sr.name
  WHEN 'admin' THEN ea.name
  WHEN 'support_message' THEN CASE WHEN sm.id IS NULL THEN NULL
                                   WHEN sm.source = 'phone' THEN COALESCE(sm.phone, 'מספר חסוי')
                                   ELSE su.full_name END
  WHEN 'admin_task' THEN t.title
  WHEN 'crm_lead' THEN cl.name
  WHEN 'crm_order' THEN co.description
  WHEN 'crm_payment' THEN CONCAT('₪', FORMAT(cp.amount, 0))
  WHEN 'crm_quote' THEN cq.description
  WHEN 'finance_entry' THEN fe.title
  WHEN 'installer_token' THEN it.label END`;
// Second line of context: whose phone, which device the relay sits on…
const AUDIT_ENTITY_CTX = `CASE a.entity
  WHEN 'user_phone' THEN upu.full_name
  WHEN 'user_email' THEN ueu.full_name
  WHEN 'device' THEN du.full_name
  WHEN 'relay' THEN rd.name
  WHEN 'schedule' THEN sd.name
  WHEN 'support_message' THEN sm.topic
  WHEN 'crm_order' THEN col.name
  WHEN 'crm_quote' THEN cql.name
  WHEN 'installer_token' THEN it.audience END`;

function auditWhere(q) {
  const cond = [];
  const params = [];
  // Numeric filters: a hand-edited URL ("?entity_id=abc") must read as "no match",
  // not as a NaN that breaks the SQL.
  const num = (v) => (v === undefined || v === '' ? undefined : (Number.isFinite(Number(v)) ? Number(v) : -1));
  if (q.actor_type) { cond.push('a.actor_type = ?'); params.push(q.actor_type); }
  if (num(q.actor_id) !== undefined) { cond.push('a.actor_id = ?'); params.push(num(q.actor_id)); }
  if (q.actor_null) cond.push('a.actor_id IS NULL'); // unidentified callers (ivr with no user)
  if (num(q.admin_id) !== undefined) { cond.push("a.actor_type = 'admin' AND a.actor_id = ?"); params.push(num(q.admin_id)); }
  if (q.entity) { cond.push('a.entity = ?'); params.push(q.entity); }
  if (num(q.entity_id) !== undefined) { cond.push('a.entity_id = ?'); params.push(num(q.entity_id)); }
  if (q.action) { cond.push('a.action = ?'); params.push(q.action); }
  if (q.from) { cond.push('a.created_at >= ?'); params.push(String(q.from)); }
  if (q.to) { cond.push('a.created_at <= ?'); params.push(String(q.to)); }
  if (num(q.before_id) !== undefined) { cond.push('a.id < ?'); params.push(num(q.before_id)); }
  const text = String(q.q || '').trim();
  if (text) {
    const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`; // literal %, _ in the search text
    cond.push(`(${AUDIT_ACTOR_NAME} LIKE ? OR ${AUDIT_ENTITY_NAME} LIKE ? OR ${AUDIT_ENTITY_CTX} LIKE ?
               OR a.action LIKE ? OR a.entity LIKE ? OR CAST(a.entity_id AS CHAR) = ? OR CAST(a.diff AS CHAR) LIKE ?)`);
    params.push(like, like, like, like, like, text, like);
  }
  // Only the text search reads the joined names; everything else is answerable
  // from audit_log alone, so aggregates can skip the 25-way join.
  return { where: cond.length ? 'WHERE ' + cond.join(' AND ') : '', params, needsJoins: Boolean(text) };
}

adminRouter.get('/audit-log', async (req, res, next) => {
  try {
    const { where, params } = auditWhere(req.query);
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const rows = await query(
      `SELECT a.id, a.actor_type, a.actor_id, a.action, a.entity, a.entity_id, a.diff, a.created_at,
              ${AUDIT_ACTOR_NAME} AS actor_name,
              ${AUDIT_ENTITY_NAME} AS entity_name,
              ${AUDIT_ENTITY_CTX} AS entity_ctx,
              s.plan_id AS sched_plan_id, s.name AS sched_plan_name, s.relay_id AS sched_relay_id
       ${AUDIT_FROM} ${where} ORDER BY a.id DESC LIMIT ${limit + 1}`,
      params,
    );
    const more = rows.length > limit;
    res.json({ rows: more ? rows.slice(0, limit) : rows, more });
  } catch (e) { next(e); }
});

// Counts for the tiles + per-day activity for the chart, under the same filters
// as the list (minus the cursor). Days are bucketed in the CLIENT's timezone:
// created_at is UTC; `tz` is the browser's IANA zone (DST-correct per row via
// CONVERT_TZ) with `tz_offset` (minutes from UTC right now) as the fallback
// should the server lack timezone tables.
adminRouter.get('/audit-log/stats', async (req, res, next) => {
  try {
    const { before_id: _skip, tz_offset, tz: tzName, ...q } = req.query;
    const { where, params, needsJoins } = auditWhere(q);
    const from = needsJoins ? AUDIT_FROM : 'FROM audit_log a';
    const day = localDayExpr({ query: { tz_offset, tz: tzName } }, 'a.created_at');
    const [[totals], byDay] = await Promise.all([
      query(
        `SELECT COUNT(*) AS total,
                SUM(a.actor_type = 'admin') AS \`admin\`, SUM(a.actor_type = 'user') AS \`user\`,
                SUM(a.actor_type = 'ivr') AS \`ivr\`, SUM(a.actor_type = 'whatsapp') AS \`whatsapp\`, SUM(a.actor_type = 'system') AS \`system\`
         ${from} ${where}`, params,
      ),
      query(
        `SELECT DATE_FORMAT(${day.expr}, '%Y-%m-%d') AS d, a.actor_type, COUNT(*) AS n
         ${from} ${where} GROUP BY 1, 2 ORDER BY 1`, [...day.params, ...params],
      ),
    ]);
    res.json({
      total: Number(totals.total), admin: Number(totals.admin || 0), user: Number(totals.user || 0),
      ivr: Number(totals.ivr || 0), whatsapp: Number(totals.whatsapp || 0), system: Number(totals.system || 0),
      by_day: byDay.map((r) => ({ d: r.d, actor_type: r.actor_type, n: Number(r.n) })),
    });
  } catch (e) { next(e); }
});

// Dropdown feed: every actor that ever acted + every (entity, action) pair seen.
adminRouter.get('/audit-log/facets', async (req, res, next) => {
  try {
    const actors = await query(
      `SELECT a.actor_type, a.actor_id, ${AUDIT_ACTOR_NAME} AS name, COUNT(*) AS n
       FROM audit_log a
       LEFT JOIN admins ad ON a.actor_type = 'admin' AND ad.id = a.actor_id
       LEFT JOIN users u ON a.actor_type IN ('user','ivr','whatsapp') AND u.id = a.actor_id
       GROUP BY 1, 2, 3 ORDER BY n DESC`,
    );
    const actions = await query('SELECT entity, action, COUNT(*) AS n FROM audit_log GROUP BY 1, 2 ORDER BY entity, n DESC');
    res.json({ actors, actions });
  } catch (e) { next(e); }
});

// ── מסד נתונים: every table's rows + footprint, server + pool vitals ──
// Row counts come from information_schema (InnoDB keeps an estimate — instant);
// ?exact=1 runs COUNT(*) per table instead (a full index scan each, so only on
// request). Everything else is one information_schema pass plus SHOW STATUS.
// MySQL 8 caches TABLES statistics for information_schema_stats_expiry seconds
// (a day by default) — the figures are read on one connection with that cache
// switched off for the session, so rows/sizes/AUTO_INCREMENT/UPDATE_TIME are
// current. Superadmin only, like the other מערכת pages.
async function freshTableStats() {
  const conn = await pool.getConnection();
  try {
    await conn.query('SET SESSION information_schema_stats_expiry = 0').catch(() => {}); // pre-8.0: no such variable, no cache either
    const [rows] = await conn.query(
      `SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_ROWS AS rows_est, DATA_LENGTH AS data_bytes,
              INDEX_LENGTH AS index_bytes, DATA_FREE AS free_bytes, AUTO_INCREMENT AS auto_increment,
              CREATE_TIME AS created_at, UPDATE_TIME AS updated_at, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`,
    );
    return rows;
  } finally { conn.release(); }
}

adminRouter.get('/db', async (req, res, next) => {
  try {
    const [tables, columns, indexes, status, vars, [ver]] = await Promise.all([
      freshTableStats(),
      query('SELECT TABLE_NAME AS name, COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() GROUP BY TABLE_NAME'),
      query('SELECT TABLE_NAME AS name, COUNT(DISTINCT INDEX_NAME) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() GROUP BY TABLE_NAME'),
      query(`SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Threads_running','Max_used_connections','Questions',
             'Slow_queries','Innodb_buffer_pool_bytes_data','Innodb_buffer_pool_bytes_dirty','Bytes_received','Bytes_sent','Connections','Aborted_connects')`),
      query("SHOW GLOBAL VARIABLES WHERE Variable_name IN ('max_connections','innodb_buffer_pool_size','version','version_comment')"),
      query('SELECT VERSION() AS v, DATABASE() AS db'),
    ]);
    const colCount = Object.fromEntries(columns.map((c) => [c.name, Number(c.n)]));
    const idxCount = Object.fromEntries(indexes.map((c) => [c.name, Number(c.n)]));
    const st = Object.fromEntries(status.map((r) => [r.Variable_name, r.Value]));
    const vr = Object.fromEntries(vars.map((r) => [r.Variable_name, r.Value]));

    // Exact counts: sequential (one scan at a time keeps the pool free for real
    // traffic), each capped at 5 s and the whole pass at 25 s so the request
    // never outlives the proxy timeout — a table that misses its cap keeps the
    // estimate and says so.
    const exact = {};
    if (req.query.exact === '1') {
      const deadline = Date.now() + 25_000;
      for (const t of tables) {
        if (Date.now() > deadline) break;
        try {
          const [row] = await query(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ COUNT(*) AS n FROM \`${t.name.replace(/`/g, '')}\``);
          exact[t.name] = Number(row.n);
        } catch { /* timed out — estimate stands */ }
      }
    }
    const mem = process.memoryUsage();
    res.json({
      db: ver.db,
      server: {
        version: vr.version || ver.v, version_comment: vr.version_comment || null,
        uptime_s: Number(st.Uptime || 0),
        threads_connected: Number(st.Threads_connected || 0), threads_running: Number(st.Threads_running || 0),
        max_used_connections: Number(st.Max_used_connections || 0), max_connections: Number(vr.max_connections || 0),
        connections_total: Number(st.Connections || 0), aborted_connects: Number(st.Aborted_connects || 0),
        questions: Number(st.Questions || 0), slow_queries: Number(st.Slow_queries || 0),
        bytes_received: Number(st.Bytes_received || 0), bytes_sent: Number(st.Bytes_sent || 0),
        buffer_pool_bytes: Number(vr.innodb_buffer_pool_size || 0),
        buffer_pool_data_bytes: Number(st.Innodb_buffer_pool_bytes_data || 0),
        buffer_pool_dirty_bytes: Number(st.Innodb_buffer_pool_bytes_dirty || 0),
      },
      pool: poolStats(),
      app: { heap_used: mem.heapUsed, rss: mem.rss, uptime_s: Math.round(process.uptime()) },
      tables: tables.map((t) => ({
        name: t.name, engine: t.engine, collation: t.collation, comment: t.comment || null,
        rows: t.name in exact ? exact[t.name] : Number(t.rows_est || 0), rows_exact: t.name in exact,
        data_bytes: Number(t.data_bytes || 0), index_bytes: Number(t.index_bytes || 0), free_bytes: Number(t.free_bytes || 0),
        auto_increment: t.auto_increment == null ? null : Number(t.auto_increment),
        columns: colCount[t.name] || 0, indexes: idxCount[t.name] || 0,
        created_at: t.created_at, updated_at: t.updated_at,
      })),
      at: new Date().toISOString(),
    });
  } catch (e) { next(e); }
});

// ── פניות תמיכה (support inbox) ──

// Unread ("new") count for the sidebar badge — polled, so keep it feather-light.
adminRouter.get('/support/count', async (req, res, next) => {
  try {
    const [row] = await query("SELECT COUNT(*) AS n FROM support_messages WHERE status = 'new' AND deleted_at IS NULL");
    res.json({ new: row.n });
  } catch (e) { next(e); }
});

adminRouter.get('/support', async (req, res, next) => {
  try {
    const cond = ['m.deleted_at IS NULL'];
    const params = [];
    if (req.query.status) { cond.push('m.status = ?'); params.push(String(req.query.status)); }
    if (req.query.user_id) { cond.push('m.user_id = ?'); params.push(Number(req.query.user_id)); }
    // source: 'web' (a registered user, from /help) or 'phone' (voice message
    // left on the sales menu by an unregistered caller — no user row).
    if (['web', 'phone', 'whatsapp'].includes(String(req.query.source))) { cond.push('m.source = ?'); params.push(String(req.query.source)); }
    if (req.query.from) { cond.push('m.created_at >= ?'); params.push(String(req.query.from)); }
    if (req.query.to) {
      // One convention with the other logs: an inclusive UTC stamp; a bare date
      // (older links) means through the end of that day.
      const to = String(req.query.to);
      cond.push('m.created_at <= ?');
      params.push(/^\d{4}-\d{2}-\d{2}$/.test(to) ? `${to} 23:59:59` : to);
    }
    if (req.query.q) {
      cond.push('(m.body LIKE ? OR m.phone LIKE ? OR u.full_name LIKE ? OR EXISTS (SELECT 1 FROM user_phones p WHERE p.user_id = u.id AND p.phone LIKE ?))');
      const like = `%${String(req.query.q)}%`;
      params.push(like, like, like, like);
    }
    const rows = await query(
      `SELECT m.id, m.user_id, m.source, m.phone, m.topic, m.body, m.transcript, m.status, m.created_at, m.updated_at, m.updated_by,
              (m.audio_file IS NOT NULL) AS has_audio, m.voicemail_hangup,
              u.full_name AS user_name, u.email AS user_email,
              (SELECT COUNT(*) FROM support_replies r WHERE r.message_id = m.id AND r.deleted_at IS NULL) AS reply_count,
              (SELECT r.sender FROM support_replies r WHERE r.message_id = m.id AND r.deleted_at IS NULL ORDER BY r.id DESC LIMIT 1) AS last_sender,
              (SELECT r.created_at FROM support_replies r WHERE r.message_id = m.id AND r.deleted_at IS NULL ORDER BY r.id DESC LIMIT 1) AS last_reply_at,
              COALESCE(m.phone, (SELECT p.phone FROM user_phones p WHERE p.user_id = u.id AND p.deleted_at IS NULL ORDER BY p.is_primary DESC, p.id LIMIT 1)) AS user_phone
         FROM support_messages m LEFT JOIN users u ON u.id = m.user_id
        WHERE ${cond.join(' AND ')} ORDER BY m.id DESC LIMIT 500`,
      params,
    );
    const counts = await query(
      "SELECT status, COUNT(*) AS n FROM support_messages WHERE deleted_at IS NULL GROUP BY status",
    );
    res.json({ rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
  } catch (e) { next(e); }
});

// Status flips are soft and reversible (new ↔ read ↔ closed) — never a delete.
adminRouter.patch('/support/:id', requireWrite, async (req, res, next) => {
  try {
    const status = String(req.body?.status || '');
    if (!['new', 'read', 'closed'].includes(status)) throw errors.validation('unknown status', { status: 'new|read|closed' });
    const r = await query(
      'UPDATE support_messages SET status = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ? AND deleted_at IS NULL',
      [status, adminActor(req), Number(req.params.id)],
    );
    if (!r.affectedRows) throw errors.notFound();
    audit(req, `support_${status}`, 'support_message', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── תגובות — chat thread on a ticket ──

// Opening the thread stamps the user's replies as seen (writers only — support
// role is read-only [D15] and must not leave a trace).
adminRouter.get('/support/:id/replies', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [m] = await query('SELECT id FROM support_messages WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!m) throw errors.notFound();
    if (req.auth.role === 'superadmin') await markRepliesSeen(id, 'user');
    res.json({ rows: await listReplies(id) });
  } catch (e) { next(e); }
});

// Voice message audio (source 'phone'). Served from data/voicemail/; when the
// background copy from Yemot has not landed yet, one more fetch is tried inline
// so a click a minute after the call usually just works. 404 = not there yet.
adminRouter.get('/support/:id/audio', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [m] = await query("SELECT id, voicemail_hangup FROM support_messages WHERE id = ? AND source = 'phone' AND deleted_at IS NULL", [id]);
    if (!m) throw errors.notFound();
    let buf = readVoicemail(id);
    if (!buf) {
      // A Yemot/config failure here is "not available yet", not a server error.
      const got = await fetchVoicemail(id, { retries: false })
        .catch((e) => { console.warn(`voicemail ${id} inline fetch:`, e.message); return false; });
      if (got) buf = readVoicemail(id);
    }
    // A hangup ticket has no recording to wait for — distinct code so the inbox
    // says "call back" instead of offering a retry.
    if (!buf && m.voicemail_hangup) throw errors.notFound('VOICEMAIL_HANGUP', 'המתקשר ניתק לפני שהשאיר הודעה — אין הקלטה');
    if (!buf) throw errors.notFound('NOT_FOUND', 'ההקלטה עדיין לא התקבלה מימות המשיח');
    res.set('Content-Type', 'audio/wav');
    res.set('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) { next(e); }
});

// Answering = engaging: a 'new' ticket becomes 'read'. Closed tickets stay
// closed (a follow-up answer doesn't reopen the queue). The user gets an email;
// a phone ticket has no user — the reply is an internal note (call-back log).
adminRouter.post('/support/:id/replies', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = cleanReplyBody(req.body?.body);
    if (!body) throw errors.validation('תגובה באורך 1–4000 תווים', { body: '1-4000' });
    const [m] = await query('SELECT id, user_id, status, source, phone FROM support_messages WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!m) throw errors.notFound();
    const replyId = await insertReply({ messageId: id, sender: 'admin', authorId: req.auth.adminId, body, createdBy: adminActor(req) });
    const status = m.status === 'new' ? 'read' : m.status;
    if (status !== m.status) {
      await query('UPDATE support_messages SET status = ?, updated_at = UTC_TIMESTAMP(), updated_by = ? WHERE id = ?', [status, adminActor(req), id]);
    }
    audit(req, 'support_reply', 'support_message', id, { reply_id: replyId });
    // A phone (voicemail) ticket may carry the caller's account, but the admin's
    // reply to it is an internal note (the inbox says so) — never emailed or listed.
    if (m.user_id && m.source !== 'phone') notifyUserOfReply({ userId: m.user_id, messageId: id, body });
    // A WhatsApp ticket gets the answer in the same chat (24h window — see whatsapp/bot.js).
    if (m.source === 'whatsapp') notifyWhatsappReply({ phone: m.phone, userId: m.user_id, messageId: id, body }).catch((e) => console.error('whatsapp reply push failed:', e.message));
    res.status(201).json({ id: replyId, status });
  } catch (e) { next(e); }
});

// ── משימות: admin to-do / follow-ups ──
// A shared task board for the team. Reads open to any admin (incl. support);
// writes are requireWrite. Soft-delete + stamped. The nav badge counts OPEN
// tasks due today or overdue — what needs attention now.

const TASK_STATUSES = ['open', 'in_progress', 'done'];
const TASK_PRIORITIES = ['low', 'normal', 'high'];
const TASK_FIELDS = ['title', 'notes', 'status', 'priority', 'due_date', 'assignee_id', 'user_id'];

// A subtask checklist → canonical JSON: at most 100 items, each {text (1–200), done}.
const cleanChecklist = (v) => {
  const arr = Array.isArray(v) ? v : [];
  const items = arr.map((it) => ({
    text: String(it?.text ?? '').trim().slice(0, 200),
    done: Boolean(it?.done),
  })).filter((it) => it.text).slice(0, 100);
  return JSON.stringify(items);
};
const parseChecklist = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

const taskBody = (b) => {
  const out = {};
  for (const f of TASK_FIELDS) {
    if (b?.[f] === undefined) continue;
    out[f] = b[f] === '' ? null : b[f];
  }
  if (b?.checklist !== undefined) out.checklist = cleanChecklist(b.checklist);
  if (out.status && !TASK_STATUSES.includes(out.status)) throw errors.validation('unknown status', { status: TASK_STATUSES.join('|') });
  if (out.priority && !TASK_PRIORITIES.includes(out.priority)) throw errors.validation('unknown priority', { priority: TASK_PRIORITIES.join('|') });
  if (out.assignee_id != null) out.assignee_id = Number(out.assignee_id) || null;
  if (out.user_id != null) out.user_id = Number(out.user_id) || null;
  return out;
};

// Light badge count — open (not done) tasks whose due date is today or past.
adminRouter.get('/tasks/count', async (req, res, next) => {
  try {
    const [row] = await query(
      "SELECT COUNT(*) AS n FROM admin_tasks WHERE deleted_at IS NULL AND status <> 'done' AND due_date IS NOT NULL AND due_date <= CURDATE()",
    );
    res.json({ due: row.n });
  } catch (e) { next(e); }
});

adminRouter.get('/tasks', async (req, res, next) => {
  try {
    const cond = ['t.deleted_at IS NULL'];
    const params = [];
    if (req.query.archived === '1') cond[0] = 't.deleted_at IS NOT NULL';
    if (req.query.status && TASK_STATUSES.includes(req.query.status)) { cond.push('t.status = ?'); params.push(req.query.status); }
    if (req.query.priority && TASK_PRIORITIES.includes(req.query.priority)) { cond.push('t.priority = ?'); params.push(req.query.priority); }
    if (req.query.assignee) {
      if (req.query.assignee === 'none') cond.push('t.assignee_id IS NULL');
      else { cond.push('t.assignee_id = ?'); params.push(Number(req.query.assignee)); }
    }
    if (req.query.due === 'overdue') cond.push("t.status <> 'done' AND t.due_date IS NOT NULL AND t.due_date <= CURDATE()");
    if (req.query.q) {
      cond.push('(t.title LIKE ? OR t.notes LIKE ?)');
      const like = `%${String(req.query.q)}%`;
      params.push(like, like);
    }
    // Done tasks sink to the bottom; everything else follows the manual
    // drag-order (sort_order), newest first within an equal order.
    const rows = await query(
      `SELECT t.*, a.name AS assignee_name, u.full_name AS user_name
         FROM admin_tasks t
         LEFT JOIN admins a ON a.id = t.assignee_id
         LEFT JOIN users u ON u.id = t.user_id
        WHERE ${cond.join(' AND ')}
        ORDER BY (t.status = 'done'), t.sort_order, t.id DESC
        LIMIT 500`,
      params,
    );
    for (const r of rows) r.checklist = parseChecklist(r.checklist);
    const counts = await query(
      "SELECT status, COUNT(*) AS n FROM admin_tasks WHERE deleted_at IS NULL GROUP BY status",
    );
    const assignees = await query("SELECT id, name FROM admins WHERE is_active = TRUE ORDER BY name");
    res.json({ rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])), assignees });
  } catch (e) { next(e); }
});

adminRouter.post('/tasks', requireWrite, async (req, res, next) => {
  try {
    const f = taskBody(req.body);
    if (!f.title || String(f.title).trim().length < 2) throw errors.validation('title required', { title: '2+ chars' });
    f.created_by = adminActor(req);
    if (f.status === 'done') f.done_at = new Date();
    // A new task floats to the top (smallest sort_order among live tasks).
    const [mn] = await query('SELECT COALESCE(MIN(sort_order), 0) - 1 AS s FROM admin_tasks WHERE deleted_at IS NULL');
    f.sort_order = mn.s;
    const r = await query(
      `INSERT INTO admin_tasks (${Object.keys(f).join(',')}) VALUES (${Object.keys(f).map(() => '?').join(',')})`,
      Object.values(f),
    );
    audit(req, 'task_create', 'admin_task', r.insertId, { after: { title: f.title } });
    res.status(201).json({ id: r.insertId });
  } catch (e) { next(e); }
});

// Persist a manual drag-reorder: the ids in their new visual order get
// sort_order = position. Only ids that belong to live tasks are touched.
adminRouter.patch('/tasks/reorder', requireWrite, async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) throw errors.validation('ids required', { ids: 'array' });
    await withTransaction(async (conn) => {
      for (let i = 0; i < ids.length; i++) {
        await conn.query('UPDATE admin_tasks SET sort_order = ? WHERE id = ? AND deleted_at IS NULL', [i, ids[i]]);
      }
    });
    audit(req, 'task_reorder', 'admin_task', null, { ids });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

adminRouter.patch('/tasks/:id', requireWrite, async (req, res, next) => {
  try {
    const f = taskBody(req.body);
    if (req.body?.deleted !== undefined) f.deleted_at = req.body.deleted ? new Date() : null; // soft archive / restore
    // done_at follows the status transition so "how long open" stays truthful.
    if (f.status !== undefined) f.done_at = f.status === 'done' ? new Date() : null;
    if (!Object.keys(f).length) throw errors.validation('nothing to update');
    f.updated_at = new Date();
    f.updated_by = adminActor(req);
    const r = await query(
      `UPDATE admin_tasks SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...Object.values(f), Number(req.params.id)],
    );
    if (!r.affectedRows) throw errors.notFound();
    audit(req, 'task_update', 'admin_task', Number(req.params.id), { after: req.body });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── CRM: לידים, הזמנות ותשלומים (admin-only sales pipeline) ──

const CRM_STATUSES = ['new', 'interested', 'not_interested', 'customer'];

// Name-autocomplete source for the lead form: system users + their phones —
// picking one links the lead (user_id) and pre-fills the numbers.
adminRouter.get('/crm/contacts', async (req, res, next) => {
  try {
    res.json(await query(
      `SELECT u.id, u.full_name,
              COALESCE(GROUP_CONCAT(p.phone ORDER BY p.is_primary DESC, p.id SEPARATOR ','), '') AS phones
         FROM users u
         LEFT JOIN user_phones p ON p.user_id = u.id AND p.deleted_at IS NULL
        WHERE u.status <> 'suspended'
        GROUP BY u.id ORDER BY u.full_name`,
    ));
  } catch (e) { next(e); }
});

adminRouter.get('/crm/leads', async (req, res, next) => {
  try {
    const cond = ['l.deleted_at IS NULL'];
    const params = [];
    if (req.query.archived === '1') { cond[0] = 'l.deleted_at IS NOT NULL'; }
    if (req.query.status && CRM_STATUSES.includes(req.query.status)) { cond.push('l.status = ?'); params.push(req.query.status); }
    if (req.query.source) { cond.push('l.source = ?'); params.push(String(req.query.source)); }
    if (req.query.from) { cond.push('l.created_at >= ?'); params.push(String(req.query.from)); }
    if (req.query.q) {
      cond.push('(l.name LIKE ? OR l.phone LIKE ? OR l.city LIKE ? OR l.notes LIKE ?)');
      const like = `%${String(req.query.q)}%`;
      params.push(like, like, like, like);
    }
    const rows = await query(
      `SELECT l.*, u.full_name AS user_name,
              (SELECT COALESCE(SUM(o.amount),0) FROM crm_orders o
                WHERE o.lead_id = l.id AND o.deleted_at IS NULL AND o.status <> 'cancelled') AS total_amount,
              (SELECT COALESCE(SUM(p.amount),0) FROM crm_payments p
                JOIN crm_orders o2 ON o2.id = p.order_id
                WHERE o2.lead_id = l.id AND p.deleted_at IS NULL AND o2.deleted_at IS NULL AND o2.status <> 'cancelled') AS total_paid
         FROM crm_leads l LEFT JOIN users u ON u.id = l.user_id
        WHERE ${cond.join(' AND ')} ORDER BY l.id DESC LIMIT 500`,
      params,
    );
    const counts = await query(
      'SELECT status, COUNT(*) AS n FROM crm_leads WHERE deleted_at IS NULL GROUP BY status',
    );
    const sources = await query(
      "SELECT DISTINCT source FROM crm_leads WHERE deleted_at IS NULL AND source IS NOT NULL AND source <> '' ORDER BY source",
    );
    res.json({
      rows,
      counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
      sources: sources.map((s) => s.source),
    });
  } catch (e) { next(e); }
});

// Full lead: orders, each with its payments — the drill-down modal's payload.
adminRouter.get('/crm/leads/:id', async (req, res, next) => {
  try {
    const [lead] = await query('SELECT l.*, u.full_name AS user_name FROM crm_leads l LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?', [Number(req.params.id)]);
    if (!lead) throw errors.notFound();
    const orders = await query('SELECT * FROM crm_orders WHERE lead_id = ? AND deleted_at IS NULL ORDER BY id DESC', [lead.id]);
    const payments = orders.length
      ? await query(`SELECT * FROM crm_payments WHERE order_id IN (${orders.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY paid_on, id`, orders.map((o) => o.id))
      : [];
    // Payments whose invoice was cancelled (a credit document was issued): no longer
    // part of what was paid, shown on the order as history.
    const credited = orders.length
      ? await query(`SELECT id, order_id, amount, method, paid_on, doc_number, credit_doc_number, credit_doc_url, credit_at, credit_reason, refund_state FROM crm_payments WHERE order_id IN (${orders.map(() => '?').join(',')}) AND credit_state = 'done' ORDER BY credit_at, id`, orders.map((o) => o.id))
      : [];
    res.json({ ...lead, orders: orders.map((o) => ({ ...o, payments: payments.filter((p) => p.order_id === o.id), credited: credited.filter((p) => p.order_id === o.id) })), quotes: await listQuotes(lead.id) });
  } catch (e) { next(e); }
});

const CRM_LEAD_FIELDS = ['name', 'phone', 'email', 'city', 'source', 'devices', 'status', 'user_id', 'notes', 'follow_up', 'tax_id'];
const crmLeadBody = (b) => {
  const out = {};
  for (const f of CRM_LEAD_FIELDS) {
    if (b?.[f] === undefined) continue;
    out[f] = b[f] === '' ? null : b[f];
  }
  if (out.status && !CRM_STATUSES.includes(out.status)) throw errors.validation('unknown status', { status: CRM_STATUSES.join('|') });
  return out;
};

adminRouter.post('/crm/leads', requireWrite, async (req, res, next) => {
  try {
    const f = crmLeadBody(req.body);
    if (!f.name || String(f.name).trim().length < 2) throw errors.validation('name required', { name: '2+ chars' });
    f.created_by = adminActor(req);
    const r = await query(
      `INSERT INTO crm_leads (${Object.keys(f).join(',')}) VALUES (${Object.keys(f).map(() => '?').join(',')})`,
      Object.values(f),
    );
    audit(req, 'crm_lead_create', 'crm_lead', r.insertId, { after: { name: f.name } });
    res.status(201).json({ id: r.insertId });
  } catch (e) { next(e); }
});

adminRouter.patch('/crm/leads/:id', requireWrite, async (req, res, next) => {
  try {
    const f = crmLeadBody(req.body);
    if (req.body?.deleted !== undefined) f.deleted_at = req.body.deleted ? new Date() : null; // soft archive / restore
    if (!Object.keys(f).length) throw errors.validation('nothing to update');
    f.updated_at = new Date();
    f.updated_by = adminActor(req);
    const r = await query(
      `UPDATE crm_leads SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...Object.values(f), Number(req.params.id)],
    );
    if (!r.affectedRows) throw errors.notFound();
    audit(req, 'crm_lead_update', 'crm_lead', Number(req.params.id), { after: req.body });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Every order in one list (admin הזמנות): with what was paid, what is still due and
// the invoices issued. Filters: order status, payment state, created-at range, text.
adminRouter.get('/crm/orders', async (req, res, next) => {
  try {
    const where = ['o.deleted_at IS NULL', 'l.deleted_at IS NULL'];
    const params = [];
    if (['open', 'delivered', 'cancelled'].includes(req.query.status)) { where.push('o.status = ?'); params.push(req.query.status); }
    // Who wrote the order: the customer from their panel (by the way they chose to pay) or the office.
    if (['card', 'rep'].includes(req.query.pref)) { where.push('o.pay_pref = ?'); params.push(req.query.pref); }
    if (req.query.pref === 'office') where.push('o.pay_pref IS NULL');
    const asDate = (v) => { const d = new Date(String(v || '')); return Number.isNaN(d.getTime()) ? null : d; };
    const from = asDate(req.query.from); const to = asDate(req.query.to);
    if (from) { where.push('o.created_at >= ?'); params.push(from); }
    if (to) { where.push('o.created_at <= ?'); params.push(to); }
    const q = String(req.query.q || '').trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (ch) => '\\' + ch)}%`;
      where.push('(l.name LIKE ? OR l.phone LIKE ? OR o.description LIKE ?)');
      params.push(like, like, like);
    }
    // The payment state is filtered in SQL and the totals come from their own
    // aggregate: filtering and summing the 500 newest rows in JS silently dropped
    // older unpaid orders and understated what is owed.
    const base = `SELECT o.id, o.lead_id, o.description, o.amount, o.status, o.created_at, o.pay_pref, o.proforma_number, o.proforma_url, o.proforma_amount, l.name AS lead_name, l.phone AS lead_phone,
              COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS paid
         FROM crm_orders o JOIN crm_leads l ON l.id = o.lead_id
        WHERE ${where.join(' AND ')}`;
    const PAY_SQL = { unpaid: 'x.paid <= 0', partial: 'x.paid > 0 AND ROUND(x.amount - x.paid, 2) > 0', paid: 'x.paid > 0 AND ROUND(x.amount - x.paid, 2) <= 0' };
    const payCond = PAY_SQL[req.query.pay] || '1=1';
    const rows = await query(`SELECT x.* FROM (${base}) x WHERE ${payCond} ORDER BY x.id DESC LIMIT 500`, params);
    // Money totals leave cancelled orders out — they are neither owed nor expected.
    const [tot] = await query(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN x.status <> 'cancelled' THEN x.amount END), 0) AS amount,
              COALESCE(SUM(CASE WHEN x.status <> 'cancelled' THEN x.paid END), 0) AS paid,
              COALESCE(SUM(CASE WHEN x.status <> 'cancelled' THEN GREATEST(ROUND(x.amount - x.paid, 2), 0) END), 0) AS due
         FROM (${base}) x WHERE ${payCond}`, params);
    const docs = rows.length
      ? await query(
        `SELECT order_id, doc_number, doc_url FROM crm_payments
          WHERE deleted_at IS NULL AND doc_url IS NOT NULL AND order_id IN (${rows.map(() => '?').join(',')}) ORDER BY id`,
        rows.map((r) => r.id))
      : [];
    const out = rows.map((r) => {
      const amount = Number(r.amount); const paid = Number(r.paid);
      const due = Math.max(0, Math.round((amount - paid) * 100) / 100);
      return {
        ...r, amount, paid, due,
        pay_state: paid <= 0 ? 'unpaid' : due > 0 ? 'partial' : 'paid',
        invoices: docs.filter((d) => d.order_id === r.id).map((d) => ({ number: d.doc_number, url: d.doc_url })),
        // Only a proforma that still asks for exactly what is owed is listed.
        proforma: proformaCurrent(r, due) ? { number: r.proforma_number, url: r.proforma_url } : null,
      };
    });
    const n2 = (v) => Math.round(Number(v) * 100) / 100;
    res.json({ rows: out, totals: { count: Number(tot.n), amount: n2(tot.amount), paid: n2(tot.paid), due: n2(tot.due) } });
  } catch (e) { next(e); }
});

// The product catalog orders are built from: 8 items (1–4 channels × with/without
// installation), priced from the same setting the service menu quotes.
const orderCatalog = async () => buildCatalog(await getSetting('menu.info.price_table', ''));
adminRouter.get('/crm/catalog', async (req, res, next) => {
  try { res.json(await orderCatalog()); } catch (e) { next(e); }
});

// Is Cardcom usable, and in which mode ('test' | 'live') — drives the pay-link and
// invoice controls on the order card.
adminRouter.get('/crm/cardcom', async (req, res, next) => {
  // + docs: who issues the documents on this server (Cardcom or Sumit) and for which payment methods.
  // + card: may a card payment be offered here (off on the live terminal while suspended).
  try { res.json({ ...(await cardPayStatus()), docs: await docsStatus() }); } catch (e) { next(e); }
});

// The customer's own pay link for an order (stable; the card page itself is opened
// on Cardcom when the customer presses "pay").
adminRouter.post('/crm/orders/:id/pay-link', requireWrite, async (req, res, next) => {
  try {
    const st = await cardPayStatus();
    if (!st.card) {
      // Switched off for customers: only a superadmin, only for the ₪1 test order.
      const [o] = await query('SELECT description, amount, created_by FROM crm_orders WHERE id = ? AND deleted_at IS NULL', [Number(req.params.id)]);
      if (!(st.configured && req.auth.role === 'superadmin' && await isSuperTestOrder(o))) throw errors.validation('תשלום בכרטיס אשראי מושבת כרגע בשרת הזה — אין קישור תשלום');
    }
    const token = await ensurePayToken(Number(req.params.id));
    audit(req, 'crm_order_pay_link', 'crm_order', Number(req.params.id));
    res.json({ url: `${req.protocol}://${req.get('host')}/pay/${token}` });
  } catch (e) { next(e); }
});

// Open (or find) the sales card of an EXISTING system user, so an order can be
// written for them: one live lead per user, created from the account's own details.
adminRouter.post('/crm/leads/for-user', requireWrite, async (req, res, next) => {
  try {
    // Same lookup the customer's own order page uses (services/crm.js).
    const lead = await leadForUser(Number(req.body?.user_id), adminActor(req));
    if (!lead.created) return res.json({ id: lead.id, created: false });
    audit(req, 'crm_lead_create', 'crm_lead', lead.id, { after: { name: lead.name, user_id: lead.user_id } });
    return res.status(201).json({ id: lead.id, created: true });
  } catch (e) { return next(e); }
});

adminRouter.post('/crm/leads/:id/orders', requireWrite, async (req, res, next) => {
  try {
    // Catalog order: the client sends item keys + quantities only; the server prices.
    let { description, amount } = req.body || {};
    let items = null;
    if (Array.isArray(req.body?.items)) {
      const priced = priceOrder(await orderCatalog(), req.body.items);
      if (!priced.items.length) throw errors.validation('בחרו לפחות פריט אחד', { items: 'required' });
      ({ items, amount, description } = priced);
    }
    // Same rows as the admin assistant writes (services/crm.js).
    const r = await createOrder({ leadId: Number(req.params.id), description, amount, notes: req.body?.notes, items, actor: adminActor(req) });
    audit(req, 'crm_order_create', 'crm_order', r.id, { after: { lead_id: r.lead_id, description: r.description, amount: r.amount } });
    res.status(201).json({ id: r.id });
  } catch (e) { next(e); }
});

// A ONE-SHEKEL test order (superadmin only): a real order of ₪1 on this sales card, so
// the whole money path can be tried for real — card charge, the invoice, cancelling it
// with a refund — at the smallest possible price. Everything after it is the ordinary
// flow; the documents it produces are real ones. The card's place in the sales
// pipeline is left as it was (an ordinary order would make it a customer).
// Only on a card that no customer account sees, or on the superadmin's OWN card: an
// order on a customer's card shows in that customer's panel and phone menu, and its
// invoice carries their name.
adminRouter.post('/crm/leads/:id/test-order', requireSuperadmin, async (req, res, next) => {
  try {
    const leadId = Number(req.params.id);
    const [lead] = await query('SELECT user_id FROM crm_leads WHERE id = ? AND deleted_at IS NULL', [leadId]);
    if (!lead) throw errors.notFound();
    if (lead.user_id) {
      const [own] = await query(
        `SELECT 1 AS ok FROM admins a JOIN user_emails e ON LOWER(e.email) = LOWER(a.email)
          WHERE a.id = ? AND e.user_id = ? AND e.deleted_at IS NULL LIMIT 1`, [req.auth.adminId, lead.user_id]);
      if (!own) throw errors.validation('הכרטיס הזה מקושר לחשבון של לקוח — הלקוח היה רואה את הזמנת הבדיקה אצלו, והחשבונית הייתה יוצאת על שמו. פתחו את הזמנת הבדיקה בכרטיס שלכם, או בכרטיס שאינו מקושר לחשבון לקוח.');
    }
    const r = await createOrder({ leadId, ...TEST_ORDER, notes: 'הזמנת בדיקה של מנהל-על (₪1)', actor: adminActor(req), keepStatus: true });
    audit(req, 'crm_order_create', 'crm_order', r.id, { after: { lead_id: r.lead_id, description: r.description, amount: r.amount, test_order: true } });
    res.status(201).json({ id: r.id });
  } catch (e) { next(e); }
});

adminRouter.patch('/crm/orders/:id', requireWrite, async (req, res, next) => {
  try {
    const f = {};
    if (req.body?.description !== undefined) f.description = String(req.body.description).trim();
    if (req.body?.amount !== undefined) {
      const amount = Number(req.body.amount);
      if (!Number.isFinite(amount) || amount < 0) throw errors.validation('amount must be >= 0', { amount: '>=0' });
      f.amount = amount;
    }
    if (req.body?.status !== undefined) {
      if (!['open', 'delivered', 'cancelled'].includes(req.body.status)) throw errors.validation('unknown status', { status: 'open|delivered|cancelled' });
      f.status = req.body.status;
    }
    if (req.body?.notes !== undefined) f.notes = req.body.notes || null;
    if (req.body?.deleted !== undefined) f.deleted_at = req.body.deleted ? new Date() : null;
    if (!Object.keys(f).length) throw errors.validation('nothing to update');
    // The proforma on file describes the order as it WAS: a new description or
    // amount makes it a different document — drop it (Cardcom keeps its copy).
    // The catalog lines go with it when the wording or the price really changed — the
    // invoice lists them, and must not list the original products under a new description.
    if (f.description !== undefined || f.amount !== undefined) Object.assign(f, PROFORMA_CLEARED, await staleItemsAfterEdit(Number(req.params.id), f));
    f.updated_at = new Date();
    f.updated_by = adminActor(req);
    const r = await query(
      `UPDATE crm_orders SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
      [...Object.values(f), Number(req.params.id)],
    );
    if (!r.affectedRows) throw errors.notFound();
    audit(req, 'crm_order_update', 'crm_order', Number(req.params.id), { after: req.body });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// One invoice attempt at a time per ORDER. A payment recorded WITH an invoice writes
// its row (doc_type='issuing') and only then calls the provider; without this lock
// another admin could see that row and send a confirmed retry while the first call
// was still running — two real invoices. Both paths take it: recording a payment
// with an invoice holds it from before the row exists; the later-issue / retry route
// takes the same one and is refused while it is held.

adminRouter.post('/crm/orders/:id/payments', requireWrite, async (req, res, next) => {
  const work = async () => {
  try {
    const method = String(req.body?.method || 'cash');
    const paidOn = String(req.body?.paid_on || '').slice(0, 10);
    const amount = Number(req.body?.amount);
    const wantDoc = Boolean(req.body?.issue_document);
    if (wantDoc && !docMethods()[method]) throw errors.validation(`חשבונית מופקת כאן רק ל: ${Object.values(docMethods()).join(', ')}`);
    const noteOf = (d) => [req.body?.note, req.body?.reference ? `אסמכתא ${String(req.body.reference).slice(0, 30)}` : null, d?.mode === 'test' ? 'בדיקה' : null].filter(Boolean).join(' · ') || null;
    // The payment row is written FIRST (validated, claimed as doc_type='issuing'),
    // the invoice second. The other order — invoice, then row — left a real,
    // undeletable tax invoice with no payment whenever the row failed to save, and
    // the retry issued a second one. Same rows as the admin assistant writes.
    const r = await addPayment({ orderId: Number(req.params.id), amount, method, paidOn, note: noteOf(null), doc: wantDoc ? { doc_type: 'issuing' } : null, actor: adminActor(req) });
    let doc = null;
    if (wantDoc) {
      try {
        doc = await createManualDocument({ orderId: Number(req.params.id), amount, method, paidOn, reference: req.body?.reference, paymentId: r.id });
      } catch (e) {
        if (e instanceof ApiError) {
          // Cardcom REFUSED (or isn't configured): no invoice exists, so — as
          // before — nothing is recorded. Undo the row this request just wrote.
          await query("DELETE FROM crm_payments WHERE id = ? AND doc_type = 'issuing'", [r.id]).catch(() => {});
          throw e;
        }
        // No answer (timeout / broken reply): the invoice may or may not exist.
        // Keep the payment, keep the claim — a blind retry could issue a second one.
        console.error(`[cardcom] invoice outcome unknown for payment ${r.id}: ${e.message}`);
        audit(req, 'crm_payment_create', 'crm_payment', r.id, { after: { order_id: r.order_id, amount: r.amount, method: r.method, paid_on: r.paid_on, invoice: 'unknown' } });
        throw new ApiError(502, 'CARDCOM_UNKNOWN', `התשלום נרשם, אבל מערכת החשבוניות לא ענתה ולא ידוע אם החשבונית הופקה. אל תרשמו את התשלום שוב — בדקו ב${docsProviderName()}, ואם אין חשבונית הפיקו אותה מהשורה של התשלום.`);
      }
      try {
        await query(`UPDATE crm_payments SET ${DOC_SET_SQL}, note = ? WHERE id = ?`, [...docColumns(doc), noteOf(doc), r.id]);
      } catch (e) {
        // Issued but not saved: the row stays 'issuing' (no second invoice); the number is in the log + audit.
        console.error(`[cardcom] invoice ${doc.doc_number} issued for payment ${r.id} but not saved: ${e.message}`);
      }
    }
    audit(req, 'crm_payment_create', 'crm_payment', r.id, { after: { order_id: r.order_id, amount: r.amount, method: r.method, paid_on: r.paid_on, doc_number: doc?.doc_number || null } });
    res.status(201).json({ id: r.id, doc_url: doc?.doc_url || null, doc_number: doc?.doc_number || null });
  } catch (e) { next(e); }
  };
  try {
    if (!req.body?.issue_document) { await work(); return; }
    const l = await withNamedLock(invoiceOrderLock(req.params.id), 0, work);
    if (!l.locked) next(errors.validation('חשבונית אחרת להזמנה הזאת בהפקה כרגע — המתינו לסיום ונסו שוב. התשלום לא נרשם.'));
  } catch (e) { next(e); }
});

// Issue the invoice LATER for a payment that was recorded without one (cash /
// transfer / Bit). The row is claimed first (doc_type='issuing'), so a double click
// or two admins can never produce two invoices for one payment. The claim is
// released only when Cardcom itself REFUSED; with no answer (timeout) or after a
// crash it stays 'issuing', because the invoice may exist. The admin gets out of
// that state on purpose: after checking in Cardcom, `retry: true` retakes it.
adminRouter.post('/crm/payments/:id/invoice', requireWrite, async (req, res, next) => {
  const id = Number(req.params.id);
  let claimed = false;
  // One issue attempt per payment at a time, across tabs, admins and processes. A
  // RETRY of a stuck row has no row state left to claim (it is already 'issuing'),
  // so two confirmed retries at once both reached Cardcom — two real invoices. Under
  // the lock the second one waits for nothing: it is refused, and a later attempt
  // re-reads the row and sees the invoice the first one saved.
  const work = async () => {
  try {
    const [p] = await query(
      "SELECT id, order_id, amount, method, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, doc_number, doc_type FROM crm_payments WHERE id = ? AND deleted_at IS NULL", [id]);
    if (!p) throw errors.notFound();
    const stuck = p.doc_type === 'issuing' && !p.doc_number;
    if (p.doc_number || (p.doc_type && !stuck)) throw errors.validation('לתשלום הזה כבר הופקה חשבונית');
    if (stuck && req.body?.retry !== true) throw errors.validation(`הפקה קודמת לא הושלמה — בדקו ב${docsProviderName()} שאין חשבונית לפני הפקה חוזרת`);
    if (!docMethods()[p.method]) throw errors.validation(`חשבונית מופקת כאן רק ל: ${Object.values(docMethods()).join(', ')}`);
    if (!stuck) {
      const claim = await query("UPDATE crm_payments SET doc_type = 'issuing' WHERE id = ? AND doc_type IS NULL AND doc_number IS NULL", [id]);
      if (!claim.affectedRows) throw errors.validation('החשבונית כבר בהפקה');
    }
    let doc;
    try {
      doc = await createManualDocument({ orderId: p.order_id, amount: Number(p.amount), method: p.method, paidOn: p.paid_on, reference: req.body?.reference, paymentId: id, recover: stuck });
    } catch (e) {
      if (e instanceof ApiError) { claimed = releasable(e, stuck); throw e; } // refused: nothing issued → release (a stuck row only when Sumit itself refused)
      console.error(`[cardcom] invoice outcome unknown for payment ${id}: ${e.message}`);
      throw new ApiError(502, 'CARDCOM_UNKNOWN', `${docsProviderName()} לא ענתה ולא ידוע אם החשבונית הופקה. בדקו ב${docsProviderName()} לפני הפקה חוזרת.`);
    }
    try {
      await query(`UPDATE crm_payments SET ${DOC_SET_SQL} WHERE id = ?`, [...docColumns(doc), id]);
    } catch (e) {
      console.error(`[cardcom] invoice ${doc.doc_number} issued for payment ${id} but not saved: ${e.message}`);
      audit(req, 'crm_payment_invoice', 'crm_payment', id, { after: { doc_number: doc.doc_number, mode: doc.mode, saved: false } });
      throw new ApiError(500, 'INVOICE_NOT_SAVED', `חשבונית ${doc.doc_number} הופקה ב${docsProviderName()} אבל לא נשמרה כאן. אל תפיקו שוב.`);
    }
    audit(req, 'crm_payment_invoice', 'crm_payment', id, { after: { doc_number: doc.doc_number, mode: doc.mode } });
    res.status(201).json({ doc_number: doc.doc_number, doc_url: doc.doc_url });
  } catch (e) {
    if (claimed) await query("UPDATE crm_payments SET doc_type = NULL WHERE id = ? AND doc_type = 'issuing'", [id]).catch(() => {});
    next(e);
  }
  };
  try {
    const [own] = await query('SELECT order_id FROM crm_payments WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!own) throw errors.notFound();
    const busyMsg = 'החשבונית כבר בהפקה — המתינו לסיום לפני ניסיון נוסף';
    // The order lock alone: it already serialises every invoice attempt of the order's
    // payments. A second, nested lock held a second connection of the small lock pool
    // per request — a handful of these at once could starve every named lock on the server.
    const o = await withNamedLock(invoiceOrderLock(own.order_id), 0, work);
    if (!o.locked) next(errors.validation(busyMsg));
  } catch (e) { next(e); }
});

// Cancel a payment's invoice: Sumit issues the credit document (חשבונית זיכוי) and the
// payment leaves the order. Only for an invoice Sumit issued. For a card payment the
// body says what happens to the money: refund 'card' (Cardcom returns it to the card)
// or 'none'.
adminRouter.post('/crm/payments/:id/cancel-invoice', requireWrite, async (req, res, next) => {
  try {
    const refund = ['card', 'none', 'already'].includes(req.body?.refund) ? req.body.refund : null;
    const out = await cancelPaymentInvoice(req.params.id, { reason: req.body?.reason, actor: adminActor(req), refund, refundChecked: req.body?.refund_checked === true });
    audit(req, 'crm_payment_cancel_invoice', 'crm_payment', Number(req.params.id), { after: { invoice: out.invoice_number, credit: out.doc_number, mode: out.mode, refund_choice: refund, refunded: out.refunded, refund_tx: out.refund_tx_id, reason: String(req.body?.reason || '').slice(0, 255) || null } });
    res.json(out);
  } catch (e) {
    // Money that moved is always logged, also when the cancel itself then failed
    // (e.refund, set by cancelPaymentInvoice); so is an outcome nobody knows.
    if (e?.code === 'CARDCOM_UNKNOWN' || e?.refund) {
      audit(req, 'crm_payment_cancel_invoice', 'crm_payment', Number(req.params.id), { after: {
        outcome: e?.code === 'CARDCOM_UNKNOWN' ? 'unknown' : 'failed', refund_choice: req.body?.refund || null,
        refunded: Boolean(e?.refund), refund_tx: e?.refund?.tx_id ?? null, refund_how: e?.refund?.how ?? null,
        error: String(e?.message || '').slice(0, 200),
      } });
    }
    next(e);
  }
});

// Email a payment's invoice to the customer (from the Zimna sender, logged in the
// email log). The address and the name default to the ORDER's own invoice details
// (the customer may have asked for the invoice under another name / address than
// the sales card's — services/orderBilling.js), else the card's; the admin may type another.
adminRouter.post('/crm/payments/:id/send-invoice', requireWrite, async (req, res, next) => {
  try {
    const [p] = await query(
      `SELECT p.id, p.amount, p.doc_number, p.doc_url, o.billing, l.id AS lead_id, l.name, l.email, l.user_id
         FROM crm_payments p JOIN crm_orders o ON o.id = p.order_id JOIN crm_leads l ON l.id = o.lead_id
        WHERE p.id = ? AND p.deleted_at IS NULL`, [Number(req.params.id)]);
    if (!p) throw errors.notFound();
    if (!p.doc_url) throw errors.validation('לתשלום הזה אין חשבונית');
    const party = invoiceParty({ name: p.name, email: p.email }, parseBilling(p.billing));
    p.name = party.name;
    const to = String(req.body?.email || party.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw errors.validation('כתובת אימייל לא תקינה', { email: 'invalid' });
    const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const amount = Number(p.amount).toLocaleString('he-IL');
    const bodyHtml = `<p>שלום ${esc(p.name)},</p><p>מצורפת חשבונית מס-קבלה מספר <b>${p.doc_number}</b> על סך <b>₪${amount}</b>.</p>`
      + `<p><a href="${esc(p.doc_url)}" style="display:inline-block;background:#2E4D56;color:#ffffff;text-decoration:none;border-radius:999px;padding:10px 22px;font-weight:bold">לצפייה בחשבונית</a></p><p>תודה שבחרתם בזימנא.</p>`;
    const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
    const assetBase = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    await sendEmail({
      to, subject: `חשבונית מס-קבלה ${p.doc_number} — זימנא`, text: `שלום ${p.name},\nחשבונית מס-קבלה מספר ${p.doc_number} על סך ₪${amount}:\n${p.doc_url}\n\nזימנא`,
      html: buildEmailHtml(bodyHtml, { assetBase }), kind: 'other', userId: p.user_id || null, adminId: req.auth?.adminId ?? null, ref: `invoice:${p.doc_number}`, from,
    });
    audit(req, 'crm_invoice_send', 'crm_payment', p.id, { after: { email: to, doc_number: p.doc_number } });
    res.json({ sent: true, to });
  } catch (e) { next(e); }
});

const PROFORMA_CLEARED = { proforma_number: null, proforma_url: null, proforma_amount: null, proforma_at: null, proforma_sent_at: null };

// Issue a proforma (חשבון עסקה) for what is still due on an order — a Cardcom
// document asking for payment, before any payment. Not sent by itself: the office
// sends it from the order card (email / WhatsApp / link). Issuing again replaces
// the one shown on the order (Cardcom keeps both). One at a time per order.
adminRouter.post('/crm/orders/:id/proforma', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const r = await withNamedLock(`crm_proforma_${id}`, 0, async () => {
      let doc;
      try {
        doc = await createProformaDocument({ orderId: id });
      } catch (e) {
        // No answer from Cardcom: the document may exist — leave a trace of the attempt.
        if (e?.code === 'CARDCOM_UNKNOWN') audit(req, 'crm_order_proforma', 'crm_order', id, { after: { outcome: 'unknown' } });
        throw e;
      }
      let saved;
      try {
        // Saved only onto the order the document was written from: an edit made while
        // Cardcom was answering (which cleared the old proforma) must not be answered
        // by putting a document of the PREVIOUS wording back on the order.
        const s = doc.snapshot;
        saved = await query(
          `UPDATE crm_orders SET proforma_number = ?, proforma_url = ?, proforma_amount = ?, proforma_at = UTC_TIMESTAMP(), proforma_sent_at = NULL
            WHERE id = ? AND deleted_at IS NULL AND status <> 'cancelled'
              AND description <=> ? AND amount = ? AND items <=> ? AND billing <=> ?`,
          [doc.doc_number, doc.doc_url, doc.amount, id, s.description, s.amount, s.items, s.billing]);
      } catch (e) {
        console.error(`[cardcom] proforma ${doc.doc_number} issued for order ${id} but not saved: ${e.message}`);
        audit(req, 'crm_order_proforma', 'crm_order', id, { after: { doc_number: doc.doc_number, amount: doc.amount, mode: doc.mode, saved: false } });
        throw new ApiError(500, 'PROFORMA_NOT_SAVED', `חשבון עסקה ${doc.doc_number} הופק ב${docsProviderName()} אבל לא נשמר כאן.`);
      }
      if (!saved.affectedRows) {
        audit(req, 'crm_order_proforma', 'crm_order', id, { after: { doc_number: doc.doc_number, amount: doc.amount, mode: doc.mode, saved: false, reason: 'order changed' } });
        throw new ApiError(409, 'ORDER_CHANGED', `ההזמנה שונתה בזמן ההפקה. חשבון עסקה ${doc.doc_number} הופק ב${docsProviderName()} לפי הנוסח הקודם ולא נשמר על ההזמנה — הפיקו חדש.`);
      }
      audit(req, 'crm_order_proforma', 'crm_order', id, { after: { doc_number: doc.doc_number, amount: doc.amount, mode: doc.mode } });
      return doc;
    });
    if (!r.locked) throw errors.validation('חשבון העסקה כבר בהפקה — המתינו לסיום');
    // A payment may have landed while Cardcom was answering — say so instead of
    // handing back a document that is already out of date.
    const now = await orderWithLead('o.id = ?', id);
    const stale = !now || now.order.status === 'cancelled' || Math.abs(Number(now.due) - Number(r.value.amount)) >= 0.005;
    res.status(201).json({ proforma_number: r.value.doc_number, proforma_url: r.value.doc_url, proforma_amount: r.value.amount, stale });
  } catch (e) { next(e); }
});

// Email an order's proforma to the customer (Zimna sender, logged in the email
// log), with the card pay link when the order can still be paid. The address and
// the name default to the order's own invoice details, else the sales card's.
adminRouter.post('/crm/orders/:id/send-proforma', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const found = await orderWithLead('o.id = ?', id);
    if (!found) throw errors.notFound();
    const [o] = await query('SELECT status, proforma_number, proforma_url, proforma_amount FROM crm_orders WHERE id = ?', [id]);
    if (!o?.proforma_number) throw errors.validation('להזמנה הזאת אין חשבון עסקה');
    const { lead, order, due } = found; // lead = the invoice party (order billing over the card)
    // Never ask a customer to pay what is no longer owed.
    if (order.status === 'cancelled') throw errors.validation('ההזמנה בוטלה — אין מה לשלוח');
    if (!(due > 0)) throw errors.validation('ההזמנה כבר שולמה במלואה — אין מה לשלוח');
    if (!proformaCurrent(o, due)) throw errors.validation('היתרה לתשלום השתנה מאז שהופק חשבון העסקה — הפיקו חשבון עסקה חדש ושלחו אותו');
    if (!o.proforma_url) throw errors.validation('חשבון העסקה הופק ללא קישור — הורידו אותו מקארדקום, או הפיקו חדש');
    const to = String(req.body?.email || lead.email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw errors.validation('כתובת אימייל לא תקינה', { email: 'invalid' });
    const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const amount = Number(o.proforma_amount).toLocaleString('he-IL');
    const name = lead.name || 'לקוח';
    const btn = (href, label, bg) => `<p><a href="${esc(href)}" style="display:inline-block;background:${bg};color:#ffffff;text-decoration:none;border-radius:999px;padding:10px 22px;font-weight:bold">${label}</a></p>`;
    const canPay = (await cardPayStatus()).card;
    const payUrl = canPay ? `${req.protocol}://${req.get('host')}/pay/${await ensurePayToken(id)}` : null;
    const bodyHtml = `<p>שלום ${esc(name)},</p><p>מצורף חשבון עסקה מספר <b>${o.proforma_number}</b> על סך <b>₪${amount}</b>.</p>`
      + btn(o.proforma_url, 'לצפייה בחשבון העסקה', '#2E4D56')
      + (payUrl ? `<p>לתשלום מאובטח בכרטיס אשראי:</p>${btn(payUrl, 'לתשלום', '#006e00')}` : '')
      + '<p>חשבונית מס-קבלה תישלח לאחר התשלום.</p><p>תודה שבחרתם בזימנא.</p>';
    const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
    const assetBase = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    await sendEmail({
      to, subject: `חשבון עסקה ${o.proforma_number} — זימנא`,
      text: `שלום ${name},\nחשבון עסקה מספר ${o.proforma_number} על סך ₪${amount}:\n${o.proforma_url}${payUrl ? `\n\nלתשלום בכרטיס אשראי:\n${payUrl}` : ''}\n\nחשבונית מס-קבלה תישלח לאחר התשלום.\n\nזימנא`,
      html: buildEmailHtml(bodyHtml, { assetBase }), kind: 'other', userId: lead.user_id || null, adminId: req.auth?.adminId ?? null, ref: `proforma:${o.proforma_number}`, from,
    });
    await query('UPDATE crm_orders SET proforma_sent_at = COALESCE(proforma_sent_at, UTC_TIMESTAMP()) WHERE id = ?', [id]);
    audit(req, 'crm_proforma_send', 'crm_order', id, { after: { email: to, doc_number: o.proforma_number } });
    res.json({ sent: true, to });
  } catch (e) { next(e); }
});

// The office shared the proforma another way (WhatsApp, a copied link): from now on
// the customer's own orders page shows it too. Only a current proforma can be shared.
adminRouter.post('/crm/orders/:id/proforma-shared', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const found = await orderWithLead('o.id = ?', id);
    if (!found) throw errors.notFound();
    const [o] = await query('SELECT status, proforma_number, proforma_amount, proforma_sent_at FROM crm_orders WHERE id = ?', [id]);
    if (!proformaCurrent(o, found.due)) throw errors.validation('חשבון העסקה אינו עדכני — הפיקו חדש');
    if (!o.proforma_sent_at) {
      await query('UPDATE crm_orders SET proforma_sent_at = UTC_TIMESTAMP() WHERE id = ? AND proforma_sent_at IS NULL', [id]);
      audit(req, 'crm_proforma_send', 'crm_order', id, { after: { via: String(req.body?.via || 'link').slice(0, 20), doc_number: o.proforma_number } });
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── הצעות מחיר (crm_quotes): Zimna's own price offer, before there is an order ──
// Built from the catalog like an order (the server prices); the office may then
// change the wording, the price (a discount) and the validity date while it is not
// approved. The customer reads it on the public page /quote/<token>.
const quoteUrl = (req, token) => `${req.protocol}://${req.get('host')}/quote/${token}`;

adminRouter.post('/crm/leads/:id/quotes', requireWrite, async (req, res, next) => {
  try {
    const priced = priceOrder(await orderCatalog(), req.body?.items);
    if (!priced.items.length) throw errors.validation('בחרו לפחות פריט אחד', { items: 'required' });
    const r = await createQuote({
      leadId: Number(req.params.id), description: priced.description, amount: priced.amount, items: priced.items,
      notes: req.body?.notes, validUntil: req.body?.valid_until, actor: adminActor(req),
    });
    audit(req, 'crm_quote_create', 'crm_quote', r.id, { after: { lead_id: r.lead_id, description: r.description, amount: r.amount, valid_until: r.valid_until } });
    res.status(201).json({ id: r.id });
  } catch (e) { next(e); }
});

// Edit, cancel or restore a quote. An approved quote is history — the order it
// became is what gets edited from then on.
adminRouter.patch('/crm/quotes/:id', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const f = {};
    if (req.body?.description !== undefined) {
      if (typeof req.body.description !== 'string') throw errors.validation('חסר תיאור', { description: 'required' });
      f.description = req.body.description.trim().slice(0, 255);
      if (f.description.length < 2) throw errors.validation('חסר תיאור', { description: 'required' });
    }
    if (req.body?.amount !== undefined) {
      const amount = Number(req.body.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw errors.validation('amount must be > 0', { amount: '>0' });
      f.amount = Math.round(amount * 100) / 100;
    }
    if (req.body?.notes !== undefined) f.notes = req.body.notes ? String(req.body.notes).slice(0, 255) : null;
    if (req.body?.valid_until !== undefined) f.valid_until = cleanValidUntil(req.body.valid_until);
    if (req.body?.status !== undefined) {
      if (!['open', 'cancelled'].includes(req.body.status)) throw errors.validation('unknown status', { status: 'open|cancelled' });
      f.status = req.body.status;
    }
    if (!Object.keys(f).length) throw errors.validation('nothing to update');
    const changed = { ...f }; // what the log records: the cleaned fields, not the raw request
    f.updated_at = new Date();
    f.updated_by = adminActor(req);
    // Under the quote's own lock: an edit must not land in the middle of an approval.
    const r = await withNamedLock(quoteLock(id), 10, async () => {
      const q = await quoteWithLead('q.id = ?', id);
      if (!q) throw errors.notFound();
      if (q.status === 'approved') throw errors.validation('הצעת המחיר כבר אושרה והפכה להזמנה — עורכים את ההזמנה');
      return query(
        `UPDATE crm_quotes SET ${Object.keys(f).map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND status <> 'approved'`,
        [...Object.values(f), id],
      );
    });
    if (!r.locked) throw errors.validation('הצעת המחיר מטופלת כרגע — נסו שוב בעוד רגע');
    if (!r.value.affectedRows) throw errors.validation('הצעת המחיר אושרה בינתיים — רעננו את הדף');
    audit(req, 'crm_quote_update', 'crm_quote', id, { after: changed });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// The office turns the quote into an order (the customer agreed by phone / in person).
adminRouter.post('/crm/quotes/:id/approve', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    // `version` = the stamp of the quote as the admin's screen showed it (services/quotes.js).
    const r = await approveQuote({ id, by: adminActor(req), actor: adminActor(req), seenVersion: req.body?.version });
    if (!r.already) audit(req, 'crm_quote_approve', 'crm_quote', id, { after: { order_id: r.order_id, amount: r.quote.amount, ...(r.recovered ? { recovered: true } : {}) } });
    res.status(r.already ? 200 : 201).json({ order_id: r.order_id, already: r.already });
  } catch (e) { next(e); }
});

// Email the quote's link to the customer (Zimna sender, logged in the email log).
// The address defaults to the sales card's; the admin may type another.
adminRouter.post('/crm/quotes/:id/send', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const q = await quoteWithLead('q.id = ?', id);
    if (!q) throw errors.notFound();
    if (q.state !== 'open') throw errors.validation(q.state === 'expired' ? 'תוקף הצעת המחיר פג — עדכנו את תאריך התוקף לפני השליחה' : 'אפשר לשלוח רק הצעת מחיר פתוחה');
    const to = String(req.body?.email || q.lead_email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw errors.validation('כתובת אימייל לא תקינה', { email: 'invalid' });
    const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const amount = Number(q.amount).toLocaleString('he-IL');
    const name = q.lead_name || 'לקוח';
    const url = quoteUrl(req, q.token);
    const until = q.valid_until ? q.valid_until.split('-').reverse().join('.') : null;
    const bodyHtml = `<p>שלום ${esc(name)},</p><p>מצורפת הצעת מחיר מספר <b>${q.id}</b> על סך <b>₪${amount}</b> כולל מע״מ${until ? `, בתוקף עד ${until}` : ''}.</p>`
      + `<p><a href="${esc(url)}" style="display:inline-block;background:#2E4D56;color:#ffffff;text-decoration:none;border-radius:999px;padding:10px 22px;font-weight:bold">לצפייה בהצעה ולאישורה</a></p>`
      + '<p>לכל שאלה אנחנו כאן: 04-3131481.</p><p>תודה שפניתם לזימנא.</p>';
    const from = String(await getSetting('email.broadcast_from', 'זימנא <noreply@zimna.co.il>')).trim();
    const assetBase = String(await getSetting('email.asset_base', '')).trim() || `${req.protocol}://${req.get('host')}`;
    await sendEmail({
      to, subject: `הצעת מחיר ${q.id} — זימנא`,
      text: `שלום ${name},\nהצעת מחיר מספר ${q.id} על סך ₪${amount} כולל מע״מ${until ? `, בתוקף עד ${until}` : ''}.\nלצפייה בהצעה ולאישורה:\n${url}\n\nזימנא · 04-3131481`,
      html: buildEmailHtml(bodyHtml, { assetBase }), kind: 'other', userId: q.lead_user_id || null, adminId: req.auth?.adminId ?? null, ref: `quote:${q.id}`, from,
    });
    await query('UPDATE crm_quotes SET sent_at = COALESCE(sent_at, UTC_TIMESTAMP()) WHERE id = ?', [id]);
    audit(req, 'crm_quote_send', 'crm_quote', id, { after: { email: to } });
    res.json({ sent: true, to });
  } catch (e) { next(e); }
});

// The office shared the quote another way (WhatsApp, a copied link): from now on the
// customer's own orders page shows it too.
adminRouter.post('/crm/quotes/:id/shared', requireWrite, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const r = await query("UPDATE crm_quotes SET sent_at = UTC_TIMESTAMP() WHERE id = ? AND sent_at IS NULL AND status = 'open' AND deleted_at IS NULL", [id]);
    if (r.affectedRows) audit(req, 'crm_quote_send', 'crm_quote', id, { after: { via: String(req.body?.via || 'link').slice(0, 20) } });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Payment removal is soft, like everything else — a typo must not erase history.
adminRouter.delete('/crm/payments/:id', requireWrite, async (req, res, next) => {
  try {
    const r = await query('UPDATE crm_payments SET deleted_at = UTC_TIMESTAMP() WHERE id = ? AND deleted_at IS NULL', [Number(req.params.id)]);
    if (!r.affectedRows) throw errors.notFound();
    audit(req, 'crm_payment_delete', 'crm_payment', Number(req.params.id));
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ── כרטיס לקוח: everything about one person in one place ──
// Opens by a registered user id (?user=), a contact/lead id (?lead=), or a raw
// phone (?phone=) from a call log / WhatsApp row. A phone with no contact yet
// (historical rows, predating auto-capture) gets one opened on the spot, so every
// number in the system opens a card.
adminRouter.get('/contact', async (req, res, next) => {
  try {
    const { user, lead, phone } = req.query;
    // Backfilling a contact row for a historical number is a WRITE — only for
    // write-capable admins (read-only 'support' still gets the card, which the
    // card builder assembles from the raw phone-keyed rows with no contact row).
    // ensureContact is idempotent (atomic find-or-create), so a prefetch/retry of
    // this GET never creates a duplicate.
    if (phone && !user && !lead && req.auth.role === 'superadmin') {
      await ensureContact(phone, { channel: 'phone', actor: { type: 'admin', id: req.auth.adminId } });
    }
    const card = await contactCard({ userId: user || null, leadId: lead || null, phone: phone || null });
    if (!card) throw errors.notFound();
    res.json(card);
  } catch (e) { next(e); }
});

// How the call-back connects the agent: 'sip' (rings a softphone — no number
// needed) or 'phone' (rings a mobile the UI must collect). Lets the button adapt.
// When callback.softphone_url is set, the "call the customer" button becomes a
// DIALER: it copies the number and opens the Zimna web-softphone (the admin dials
// out, no ring/bridge). Otherwise it falls back to the bridge/SIP callback.
adminRouter.get('/contact/call-config', async (req, res, next) => {
  try {
    const softphoneUrl = String(await getSetting('callback.softphone_url', '')).trim();
    // The admin's own number (admins.phone): the "ring my mobile" leg is filled with it,
    // so nobody has to type their own phone into the dialog.
    const [me] = await query('SELECT phone FROM admins WHERE id = ?', [req.auth.adminId]);
    res.json({ mode: softphoneUrl ? 'dialer' : callMode(), softphone_url: softphoneUrl || null, my_phone: me?.phone || null });
  } catch (e) { next(e); }
});

// Call this contact back from the system: a Yemot BRIDGE campaign rings the agent
// (req.body.agent_phone, default the admin's own number) and the customer, then
// connects them — the customer sees the Zimna caller-ID. Costs Yemot units, so the
// UI confirms first; every attempt is logged (callbacks) and audited.
adminRouter.post('/contact/callback', requireWrite, async (req, res, next) => {
  try {
    const r = await bridgeCall({
      customerPhone: req.body?.phone,
      agentPhone: req.body?.agent_phone,
      via: req.body?.via === 'phone' ? 'phone' : null,
      leadId: req.body?.lead ? Number(req.body.lead) : null,
      userId: req.body?.user ? Number(req.body.user) : null,
      actor: adminActor(req),
    });
    audit(req, 'contact_callback', 'callback', r.id, { phone: r.phone, agent_phone: r.agentPhone });
    // Archive the recording once the call ends (polls Yemot's BridgeCall log).
    if (r.status === 'ok') archiveCallRecordingInBackground({ id: r.id, phone: r.phone, at: new Date() });
    res.status(201).json(r);
  } catch (e) { next(e); }
});

// The outbound calls placed for a contact (by user/lead/phone), newest first — each
// row can be played via /contact/callbacks/:id/recording below.
adminRouter.get('/contact/callbacks', async (req, res, next) => {
  try {
    const where = [];
    const args = [];
    if (req.query.user) { where.push('user_id = ?'); args.push(Number(req.query.user)); }
    if (req.query.lead) { where.push('lead_id = ?'); args.push(Number(req.query.lead)); }
    const phones = String(req.query.phone || '').split(',').map((p) => p.replace(/\D/g, '')).filter(Boolean);
    if (phones.length) {
      where.push(`REPLACE(REPLACE(phone, '-', ''), ' ', '') IN (${phones.map(() => '?').join(',')})`);
      args.push(...phones);
    }
    if (!where.length) return res.json({ callbacks: [] });
    const rows = await query(
      `SELECT id, phone, status, created_at, recording_path, dial_status, answer_secs FROM callbacks
         WHERE (${where.join(' OR ')}) AND status = 'ok'
         ORDER BY id DESC LIMIT 20`,
      args,
    );
    // The play button is offered only for an answered call of 2+ seconds (the user,
    // 2026-12-03): 'playable' | 'unanswered' | 'pending' — see recordingState().
    res.json({
      callbacks: rows.map((r) => {
        const needsFile = r.recording_path && r.recording_path !== 'none' && r.answer_secs == null;
        const wav = needsFile ? readCallRecording(r.id) : null;
        const wavSecs = wav ? wavSeconds(wav) : null;
        // Measured once, then remembered: the next opening of the card reads no file.
        if (wavSecs != null) query('UPDATE callbacks SET answer_secs = ? WHERE id = ? AND answer_secs IS NULL', [Math.floor(wavSecs), r.id]).catch(() => {});
        return { id: r.id, phone: r.phone, status: r.status, created_at: r.created_at, recording: recordingState(r, wavSecs, Date.now() - new Date(r.created_at).getTime()) };
      }),
    });
  } catch (e) { next(e); }
});

// Stream one call's recording, fetched live from Yemot (nothing stored our side).
// 404 when the call wasn't answered / isn't in the BridgeCall log yet.
adminRouter.get('/contact/callbacks/:id/recording', async (req, res, next) => {
  try {
    const [cb] = await query('SELECT id, phone, created_at, recording_path FROM callbacks WHERE id = ?', [Number(req.params.id)]);
    if (!cb) throw errors.notFound();
    const sendWav = (buf) => { res.set('Content-Type', 'audio/wav'); res.set('Cache-Control', 'no-store'); res.send(buf); };
    const disk = readCallRecording(cb.id); // archived copy (permanent)
    if (disk) return sendWav(disk);
    if (cb.recording_path === 'none') throw errors.notFound('NO_RECORDING', 'אין הקלטה לשיחה זו (השיחה לא נענתה)');
    // Not archived yet → fetch live from Yemot, and kick off archiving for next time.
    const wav = await fetchCallRecording({ phone: cb.phone, at: cb.created_at })
      .catch((e) => { console.warn(`call recording ${cb.id}:`, e.message); return null; });
    if (!wav) throw errors.notFound('NO_RECORDING', 'אין הקלטה לשיחה זו (ייתכן שהשיחה לא נענתה)');
    archiveCallRecordingInBackground({ id: cb.id, phone: cb.phone, at: cb.created_at });
    sendWav(wav);
  } catch (e) { next(e); }
});

// ── תיעוד: the repository's own documents, read-only, for the admin panel ──
// A fixed whitelist of files at the repo root; `section` returns one "## N."
// section of a document (the spec is long — the desk is run by §10 alone).
const DOCS_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DOCS = [
  { key: 'tree', file: 'SERVICE-TREE.md', title: 'מוקד שירות — העץ המלא' },
  { key: 'spec', file: 'SPEC.md', title: 'מפרט (SPEC)', section: 10 },
  { key: 'plan', file: 'PLAN.md', title: 'תוכנית (PLAN)' },
  { key: 'readme', file: 'README.md', title: 'README' },
];
function docSection(markdown, n) {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp('^## ' + n + '[.]').test(l));
  if (start < 0) return markdown;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n');
}
adminRouter.get('/docs', requireSuperadmin, (req, res) => {
  res.json({ docs: DOCS.map(({ key, file, title, section }) => ({ key, file, title, section: section || null })) });
});
adminRouter.get('/docs/:key', requireSuperadmin, async (req, res, next) => {
  try {
    const d = DOCS.find((x) => x.key === req.params.key);
    if (!d) throw errors.notFound();
    const full = path.join(DOCS_ROOT, d.file);
    const text = await fs.readFile(full, 'utf8');
    const n = Number(req.query.section);
    const markdown = Number.isInteger(n) && n > 0 ? docSection(text, n) : text;
    // The file's mtime is the checkout time (deploy.sh resets the tree), so the
    // edit date comes from git: the last commit that touched this file. The
    // running build's commit is what the GitHub link must point at.
    const { appVersion } = await import('../../config/version.js');
    let edited = null;
    try {
      edited = execFileSync('git', ['log', '-1', '--format=%cd', '--date=format:%d.%m.%Y %H:%M', '--', d.file], { cwd: DOCS_ROOT, timeout: 5000 }).toString().trim() || null;
    } catch { /* no git on this host — the page shows the build only */ }
    res.json({ key: d.key, file: d.file, title: d.title, markdown, commit: appVersion.commit, edited });
  } catch (e) { next(e); }
});

// ── מוקד שירות, phase 4 (2026-10-27): the agent's side ──
// Enrichment of one ticket: summary, urgency, facts, a suggested reply the
// agent sends or edits (services/ticketEnrich.js). Cached per ticket; ?force=1
// recomputes. Costs a model call → write permission, like a reply.
adminRouter.post('/support/:id/enrich', requireWrite, async (req, res, next) => {
  try {
    const { enrichTicket } = await import('../../services/ticketEnrich.js');
    const r = await enrichTicket({ id: Number(req.params.id), force: String(req.query.force || '') === '1', adminId: req.auth.adminId });
    res.json({ enrichment: r }); // null = no key / over budget — the page says so
  } catch (e) { next(e); }
});

// The weekly desk numbers (services/deskStats.js). Read-only, any admin role.
adminRouter.get('/support-desk', async (req, res, next) => {
  try {
    const { deskStats } = await import('../../services/deskStats.js');
    res.json(await deskStats({ weeks: Math.min(Math.max(Number(req.query.weeks) || 8, 1), 26) }));
  } catch (e) { next(e); }
});
