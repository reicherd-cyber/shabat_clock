// Meta Cloud API webhook for the business WhatsApp number.
//   GET  /whatsapp/webhook  — one-time subscription handshake (hub.challenge)
//   POST /whatsapp/webhook  — inbound messages + delivery statuses
// Mounted BEFORE express.json() in app.js with a raw-body parser: the
// signature is an HMAC over the exact bytes Meta sent, so the body must not be
// re-serialised before checking. Always answers 200 fast and does the real
// work afterwards — Meta retries (and eventually disables) a slow webhook.
import { Router, raw } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { signatureValid, extractInbound, allFromTestPhones, devWebhookUrl } from './parse.js';
import { getSetting } from '../services/settings.js';
import { query } from '../db/pool.js';
import { normalizePhone, parsePhoneList } from '../services/phone.js';
import { handleInbound } from './bot.js';
import { recordFailure } from '../services/authFailures.js';

// A refused webhook call is counted (monitor/guardian.js: webhook_forgeries).
const refused = (req) => recordFailure(String(req.ip || '').slice(0, 15), 'wa_webhook').catch(() => {});

export const whatsappRouter = Router();

const tokenMatches = (given) => {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(env.whatsapp.verifyToken || '');
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

whatsappRouter.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && tokenMatches(req.query['hub.verify_token'])) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] || ''));
  }
  return res.sendStatus(403);
});

// ── Dev forwarding ── the same test phones whose CALLS go to the dev server
// (setting ivr.dev_forward_phones, see ivr/router.js) have their WhatsApp messages
// handed to it too, so a new build of the bot is tried on the real number while
// every other sender stays on production. Only where IVR_DEV_FORWARD_URL is set
// (production). The delivery is passed on byte for byte with Meta's signature — the
// dev server checks it with the same app secret — and the marker header stops a
// misconfigured dev server from forwarding back. If the dev server does not take
// it, production answers as usual: a test phone is never left without a reply.
async function forwardedToDev(req, body, msgs) {
  const url = devWebhookUrl(env.ivrDevForwardUrl);
  if (!url || req.get('X-WA-Forwarded') === '1' || !msgs.length) return false;
  if (!allFromTestPhones(msgs, parsePhoneList(await getSetting('ivr.dev_forward_phones')), normalizePhone)) return false;
  try {
    const r = await fetch(url, {
      method: 'POST', body, signal: AbortSignal.timeout(8_000),
      headers: { 'content-type': req.get('content-type') || 'application/json', 'x-hub-signature-256': req.get('x-hub-signature-256') || '', 'X-WA-Forwarded': '1' },
    });
    if (!r.ok) throw new Error(`dev server answered ${r.status}`);
    // Production still knows the person wrote, and when (the 24-hour WhatsApp window,
    // the chat log) — without the words, which belong to the dev server's conversation.
    // Written only once the dev server took the delivery: a row here would make
    // production's own handler drop the message as already seen.
    for (const m of msgs) {
      await query(
        "INSERT IGNORE INTO whatsapp_messages (wa_message_id, phone, user_id, direction, kind, body, status) VALUES (?,?,NULL,'in',?,?,'forwarded')",
        [m.waId, normalizePhone(m.from), m.buttonId ? 'button' : (m.type || 'text'), '[הועבר לשרת הבדיקות]'],
      ).catch((e) => console.error('[whatsapp] forward trace failed:', e.message));
    }
    return true;
  } catch (e) {
    console.error(`[whatsapp] dev forward failed (${normalizePhone(msgs[0]?.from)}):`, e.message);
    return false;
  }
}

whatsappRouter.post('/webhook', raw({ type: () => true, limit: '1mb' }), (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  if (env.whatsapp.appSecret) {
    if (!signatureValid(body, req.get('x-hub-signature-256'), env.whatsapp.appSecret)) { refused(req); return res.sendStatus(403); }
  } else if (env.nodeEnv !== 'development' && env.nodeEnv !== 'test') {
    // Unsigned traffic is accepted only on a developer's machine. Production
    // AND staging refuse it (staging shares the production database, so a
    // forged POST there could order a real customer's relays off).
    console.error('[whatsapp] WHATSAPP_APP_SECRET is not set — webhook refused');
    refused(req);
    return res.sendStatus(403);
  }
  let payload;
  try {
    payload = JSON.parse(body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  res.sendStatus(200);
  const msgs = extractInbound(payload);
  forwardedToDev(req, body, msgs).catch(() => false).then((forwarded) => {
    if (forwarded) return;
    for (const msg of msgs) handleInbound(msg).catch((e) => console.error('[whatsapp] inbound failed:', e));
  });
});
