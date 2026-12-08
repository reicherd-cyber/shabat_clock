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
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { errors } from '../../config/errors.js';
import { receivePublishedRecording } from '../../services/ivrAudio.js';
import { logAction } from '../../services/audit.js';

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
