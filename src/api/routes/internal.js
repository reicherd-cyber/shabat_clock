// Server-to-server calls between our own instances (no browser session).
//
// POST /api/v1/internal/recordings/publish — the dev server asking production to
// put a demo recording live (services/ivrAudio.js). Dev cannot do it alone: the
// databases are separate, and a live file without production's settings row is
// never played. Guarded by a shared secret (RECORDINGS_PUBLISH_SECRET, the same
// value in both .env files); answers 404 anywhere but production or with no
// secret configured, so the route does not exist as far as a prober can tell.
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { errors } from '../../config/errors.js';
import { receivePublishedRecording } from '../../services/ivrAudio.js';
import { logAction } from '../../services/audit.js';

export const internalRouter = Router();

const MIN_SECRET = 24;

export function publishSecretOk(given, expected = env.recordingsPublish.secret) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return b.length >= MIN_SECRET && a.length === b.length && timingSafeEqual(a, b);
}

internalRouter.post('/internal/recordings/publish', async (req, res, next) => {
  try {
    if (env.nodeEnv !== 'production' || env.recordingsPublish.secret.length < MIN_SECRET) throw errors.notFound();
    if (!publishSecretOk(req.get('x-publish-secret'))) throw errors.forbidden();
    const b = req.body || {};
    const out = await receivePublishedRecording(b);
    const adminId = Number.isInteger(b.admin_id) && b.admin_id > 0 ? b.admin_id : null;
    await logAction(adminId ? { type: 'admin', id: adminId } : { type: 'system', id: null },
      'publish_to_prod', 'ivr_recording', null, { key: out.key, text: out.text, voice: out.voice, via: 'dev' });
    res.json(out);
  } catch (e) { next(e); }
});
