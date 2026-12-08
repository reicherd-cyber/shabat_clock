// IVR recordings manager — server side of the admin "הקלטות מענה" page. Wraps the
// same pipeline as scripts/ivr-audio.mjs (Edge neural TTS → 8kHz mono WAV → Yemot
// UploadFile), but per-key on demand so an admin can edit a prompt's text and
// re-record it in place. The manifest (deploy/ivr-audio.json) fixes each key's
// Yemot file number and holds the original texts; the CURRENT text/voice live in
// settings (ivr.audio_text.<key> / ivr.audio_voice.<key>) so edits survive deploys.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { env } from '../config/env.js';
import { errors } from '../config/errors.js';
import { getSetting, putSettings } from './settings.js';

const MANIFEST = fileURLToPath(new URL('../../deploy/ivr-audio.json', import.meta.url));
export const VOICES = ['he-IL-AvriNeural', 'he-IL-HilaNeural'];

const manifest = () => JSON.parse(readFileSync(MANIFEST, 'utf8'));
// Every recording key becomes a file name: only manifest keys (own properties —
// not 'constructor'/'__proto__') of a plain shape may reach the filesystem.
const KEY_RE = /^[A-Za-z0-9_.-]+$/;
function assertKey(key, files = manifest().files) {
  if (!KEY_RE.test(String(key)) || !Object.hasOwn(files, key)) throw errors.validation('הקלטה לא מוכרת');
  return files[key];
}

// ── Dev-only recordings ──
// Staging (and local) edit a PARALLEL copy that only the dev line hears, so
// production is never touched until an admin presses "publish". The dev audio
// sits in its own Yemot folder (98/<n>, beside the live 99/<n>), and its
// text/voice/active live in parallel *_dev settings the staging server prefers
// (see router.js speak()). Only NODE_ENV=production writes and serves the live
// files; everywhere else, a save is a dev save. The phone system is shared but the
// databases are not — see publishDevToProd for how a take reaches production.
export const DEV_SCOPE = env.nodeEnv !== 'production';
const devFileRef = (file) => String(file).replace(/^\d+\//, '98/');
const scopeKeys = (scope, key) => (scope === 'dev'
  ? { audio: `ivr.audio_dev.${key}`, text: `ivr.audio_text_dev.${key}`, voice: `ivr.audio_voice_dev.${key}` }
  : { audio: `ivr.audio.${key}`, text: `ivr.audio_text.${key}`, voice: `ivr.audio_voice.${key}` });

// One cap for a prompt's text wherever it is saved — production refuses a longer
// one at publish time, so a longer demo text would be a take that cannot go live.
const MAX_TEXT = 500;

const yemotToken = () => {
  const token = env.otpYemot.token;
  if (!token) throw errors.validation('OTP_YEMOT_TOKEN אינו מוגדר בשרת');
  return token;
};

// The text production shows for a prompt: the saved one, else the manifest's original.
const prodTextOf = async (key) => (await getSetting(`ivr.audio_text.${key}`)) || manifest().texts[key] || '';

export async function listRecordings() {
  const { voice, texts, files, retired = {} } = manifest();
  const rows = [];
  for (const [key, file] of Object.entries(files)) {
    const devAudio = await getSetting(`ivr.audio_dev.${key}`);
    const prodText = await prodTextOf(key);
    const devText = (await getSetting(`ivr.audio_text_dev.${key}`)) || '';
    rows.push({
      key,
      file,
      // Prod values — what production callers hear (unchanged by a dev save).
      text: prodText,
      voice: (await getSetting(`ivr.audio_voice.${key}`)) || voice,
      active: !!(await getSetting(`ivr.audio.${key}`)),
      // The dev-only override the staging line hears; null when it matches prod.
      // A text saved on dev with no new recording is an override too (file: null) —
      // it waits for a publish like a recording does.
      dev: devAudio ? {
        file: devAudio,
        text: devText,
        voice: (await getSetting(`ivr.audio_voice_dev.${key}`)) || voice,
      } : (devText && devText !== prodText ? { file: null, text: devText, voice: null } : null),
      has_backup: existsSync(backupWav(key)),
      // A prompt no call flow plays any more (declared in the manifest). The audio
      // still lives on Yemot; the badge just tells the admin it is safe to hide.
      retired: Object.hasOwn(retired, key),
      retired_reason: Object.hasOwn(retired, key) ? retired[key] : null,
      // Soft "delete": an admin tucked it away into the library's hidden section.
      // Purely cosmetic — it never changes what a live call hears — so restoring is
      // a one-click flip. Survives deploys (settings row, not the tracked manifest).
      hidden: !!(await getSetting(`ivr.audio_hidden.${key}`)),
      pending: existsSync(pendingWav(key))
        ? (({ kind, voice: pv, saved_at }) => ({ kind: kind || 'tts', voice: pv, saved_at }))(readPendingMeta(key) || {})
        : null,
    });
  }
  return { voices: VOICES, default_voice: voice, env: env.nodeEnv, dev_scope: DEV_SCOPE, rows };
}

// Soft delete / restore for the library view. We only toggle a visibility flag and
// never touch ivr.audio.<key>, so a prompt that is somehow still referenced keeps
// playing even while hidden — hiding declutters the admin page, it does not disable
// a live prompt. Fully restorable (see [[feedback-remove-disable-confirm]]).
export async function setRecordingHidden(key, hidden) {
  assertKey(key);
  await putSettings([{ setting_key: `ivr.audio_hidden.${key}`, setting_value: hidden ? '1' : '' }]);
  return { key, hidden: !!hidden };
}

// Approve-everything: upload every pending draft, per-key isolation — one bad
// take must not block the rest. Returns what happened to each.
export async function uploadAllPending() {
  const { files } = manifest();
  const results = [];
  for (const key of Object.keys(files)) {
    if (!existsSync(pendingWav(key))) continue;
    try {
      results.push({ ...(await uploadPendingRecording(key)), ok: true });
    } catch (e) {
      results.push({ key, ok: false, error: e.message });
    }
  }
  if (!results.length) throw errors.validation('אין טיוטות ממתינות להעלאה');
  return results;
}

// ── one-step undo: the previous live version, snapshotted before each upload ──
// Survives deploys (untracked data/ dir), unlike the tmp pending files.
const backupDir = fileURLToPath(new URL('../../data/ivr-audio-backup', import.meta.url));
const backupWav = (key) => path.join(backupDir, `${key}.wav`);
const backupMetaF = (key) => path.join(backupDir, `${key}.json`);

// Snapshot what is CURRENTLY live (Yemot audio + settings) so it can be restored.
// Best-effort: a key that was never uploaded has nothing to snapshot.
async function snapshotCurrent(key) {
  try {
    const buf = await downloadYemotWav(assertKey(key)); // the live prod file, regardless of dev scope
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(backupWav(key), buf);
    writeFileSync(backupMetaF(key), JSON.stringify({
      text: (await getSetting(`ivr.audio_text.${key}`)) || '',
      voice: (await getSetting(`ivr.audio_voice.${key}`)) || '',
      active: !!(await getSetting(`ivr.audio.${key}`)),
      saved_at: new Date().toISOString(),
    }));
    return true;
  } catch {
    return false;
  }
}

async function uploadWavToYemot(file, wavBuf) {
  const form = new FormData();
  form.set('token', yemotToken());
  form.set('path', `ivr2:/${file}.wav`);
  form.set('upload', new Blob([wavBuf], { type: 'audio/wav' }), `${path.basename(file)}.wav`);
  const up = await fetch('https://www.call2all.co.il/ym/api/UploadFile', {
    method: 'POST', body: form, signal: AbortSignal.timeout(30_000),
  });
  const body = await up.json().catch(() => ({}));
  if (!up.ok || body.responseStatus !== 'OK') {
    throw errors.validation(`העלאה לימות נכשלה: ${body.message || body.responseStatus || up.status}`);
  }
}

// Swap back to the snapshotted previous version. The version being replaced is
// snapshotted in its place, so undo-of-undo toggles between the two.
export async function undoLastUpload(key) {
  const { files } = manifest();
  const file = assertKey(key, files);
  if (!file) throw errors.validation('הקלטה לא מוכרת');
  let meta;
  let wavBuf;
  try {
    meta = JSON.parse(readFileSync(backupMetaF(key), 'utf8'));
    wavBuf = readFileSync(backupWav(key));
  } catch {
    throw errors.validation('אין גרסה קודמת לשחזור');
  }

  // capture the current (about-to-be-replaced) version before overwriting
  let current = null;
  try {
    current = {
      buf: await fetchRecordingAudio(key),
      meta: {
        text: (await getSetting(`ivr.audio_text.${key}`)) || '',
        voice: (await getSetting(`ivr.audio_voice.${key}`)) || '',
        active: !!(await getSetting(`ivr.audio.${key}`)),
        saved_at: new Date().toISOString(),
      },
    };
  } catch { /* nothing live to capture */ }

  await uploadWavToYemot(file, wavBuf);
  await putSettings([
    { setting_key: `ivr.audio.${key}`, setting_value: meta.active ? file : '' },
    ...(meta.text ? [{ setting_key: `ivr.audio_text.${key}`, setting_value: meta.text }] : []),
    ...(meta.voice ? [{ setting_key: `ivr.audio_voice.${key}`, setting_value: meta.voice }] : []),
  ]);

  if (current) {
    writeFileSync(backupWav(key), current.buf);
    writeFileSync(backupMetaF(key), JSON.stringify(current.meta));
  } else {
    rmSync(backupWav(key), { force: true });
    rmSync(backupMetaF(key), { force: true });
  }
  return {
    key, file,
    text: meta.text || manifest().texts[key] || '',
    voice: meta.voice || manifest().voice,
    active: meta.active, has_backup: !!current,
  };
}

// Two-step flow: (1) generateRecording / savePendingFromUpload — a PENDING take
// the admin can listen to; (2) uploadPendingRecording — push the approved WAV to
// Yemot (the IVR picks it up within the settings-cache TTL, ~30s). Nothing
// reaches the live line until step 2. Pending takes are DRAFTS that persist on
// disk (data/, survives restarts and deploys) — one person can record today and
// another can review and upload days later, per key or all at once.
const workDir = path.join(os.tmpdir(), 'ivr-audio-admin');
const pendingDir = fileURLToPath(new URL('../../data/ivr-audio-pending', import.meta.url));
const pendingWav = (key) => path.join(pendingDir, `${key}.wav`);
const pendingMeta = (key) => path.join(pendingDir, `${key}.json`);

const readPendingMeta = (key) => {
  try { return JSON.parse(readFileSync(pendingMeta(key), 'utf8')); } catch { return null; }
};

export function discardAllPending() {
  const { files } = manifest();
  const removed = [];
  for (const key of Object.keys(files)) {
    if (!existsSync(pendingWav(key))) continue;
    rmSync(pendingWav(key), { force: true });
    rmSync(pendingMeta(key), { force: true });
    removed.push(key);
  }
  if (!removed.length) throw errors.validation('אין טיוטות ממתינות');
  return { removed };
}

export function discardPending(key) {
  assertKey(key);
  if (!existsSync(pendingWav(key))) throw errors.validation('אין טיוטה ממתינה');
  rmSync(pendingWav(key), { force: true });
  rmSync(pendingMeta(key), { force: true });
  return { key };
}

export async function generateRecording(key, { text, voice } = {}) {
  const { files, voice: defVoice } = manifest();
  assertKey(key, files);
  const spoken = String(text || '').trim();
  if (!spoken || spoken.length > 500) throw errors.validation('נדרש טקסט (עד 500 תווים)');
  const v = VOICES.includes(voice) ? voice : defVoice;

  mkdirSync(workDir, { recursive: true });
  const mp3 = path.join(workDir, `${key}.mp3`);

  const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
  const tts = new MsEdgeTTS();
  await tts.setMetadata(v, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const res = await tts.toStream(spoken);
  const stream = res.audioStream ?? res;
  const chunks = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  const buf = Buffer.concat(chunks);
  if (buf.length < 1000) throw errors.validation('יצירת הקול נכשלה, נסו שוב');
  writeFileSync(mp3, buf);

  mkdirSync(pendingDir, { recursive: true });
  const require = createRequire(import.meta.url);
  const ffmpeg = require('ffmpeg-static');
  const r = spawnSync(ffmpeg, ['-y', '-i', mp3, '-ar', '8000', '-ac', '1', '-acodec', 'pcm_s16le', pendingWav(key)], { stdio: 'pipe' });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);

  writeFileSync(pendingMeta(key), JSON.stringify({ text: spoken, voice: v, kind: 'tts', saved_at: new Date().toISOString() }));
  return { key, text: spoken, voice: v };
}

// Self-recorded audio from the admin's microphone (webm/ogg/mp4 — whatever the
// browser's MediaRecorder produced) → same pending 8kHz WAV as the TTS path, so
// listen/approve/upload work identically. voice is marked 'self'.
export function savePendingFromUpload(key, buf, { text } = {}) {
  const { files } = manifest();
  assertKey(key, files);
  if (!buf || buf.length < 2000) throw errors.validation('ההקלטה ריקה או קצרה מדי — נסו שוב');
  if (buf.length > 20 * 1024 * 1024) throw errors.validation('ההקלטה ארוכה מדי');
  if (String(text || '').trim().length > MAX_TEXT) throw errors.validation(`הטקסט ארוך מדי (עד ${MAX_TEXT} תווים)`);

  mkdirSync(workDir, { recursive: true });
  mkdirSync(pendingDir, { recursive: true });
  const src = path.join(workDir, `${key}.own`);
  writeFileSync(src, buf);

  const require = createRequire(import.meta.url);
  const ffmpeg = require('ffmpeg-static');
  const r = spawnSync(ffmpeg, ['-y', '-i', src, '-ar', '8000', '-ac', '1', '-acodec', 'pcm_s16le', pendingWav(key)], { stdio: 'pipe' });
  rmSync(src, { force: true });
  if (r.status !== 0) throw errors.validation('המרת ההקלטה נכשלה — נסו להקליט שוב');

  writeFileSync(pendingMeta(key), JSON.stringify({ text: String(text || '').trim(), voice: 'self', kind: 'self', saved_at: new Date().toISOString() }));
  return { key, voice: 'self' };
}

// The pending (not yet uploaded) WAV, for in-modal listening.
export function fetchPendingAudio(key) {
  assertKey(key);
  try {
    return readFileSync(pendingWav(key));
  } catch {
    throw errors.validation('אין הקלטה ממתינה — צרו הקלטה חדשה תחילה');
  }
}

export async function uploadPendingRecording(key, { text } = {}) {
  const { files } = manifest();
  const file = assertKey(key, files);
  if (!file) throw errors.validation('הקלטה לא מוכרת');
  let meta;
  let wavBuf;
  try {
    meta = JSON.parse(readFileSync(pendingMeta(key), 'utf8'));
    wavBuf = readFileSync(pendingWav(key));
  } catch {
    throw errors.validation('אין הקלטה ממתינה — צרו הקלטה חדשה תחילה');
  }
  // Self recordings: the display text is documentation, not the audio source —
  // the freshest edit wins.
  if (String(text || '').trim()) meta.text = String(text).trim();
  if (String(meta.text || '').length > MAX_TEXT) throw errors.validation(`הטקסט ארוך מדי (עד ${MAX_TEXT} תווים)`);

  // Dev save (staging/local): write the parallel dev copy only — production is
  // untouched until a "publish". No prod backup is taken (nothing live changed).
  if (DEV_SCOPE) {
    const devFile = devFileRef(file);
    await uploadWavToYemot(devFile, wavBuf);
    const k = scopeKeys('dev', key);
    await putSettings([
      { setting_key: k.audio, setting_value: devFile },
      ...(meta.text ? [{ setting_key: k.text, setting_value: meta.text }] : []),
      { setting_key: k.voice, setting_value: meta.voice },
    ]);
    rmSync(pendingWav(key), { force: true });
    rmSync(pendingMeta(key), { force: true });
    return { key, file: devFile, text: meta.text, voice: meta.voice, active: true, scope: 'dev', dev: { file: devFile, text: meta.text, voice: meta.voice } };
  }

  // Prod save: keep the outgoing live version for one-step undo, then replace it.
  const hasBackup = await snapshotCurrent(key);
  await uploadWavToYemot(file, wavBuf);
  await putSettings([
    { setting_key: `ivr.audio.${key}`, setting_value: file },
    ...(meta.text ? [{ setting_key: `ivr.audio_text.${key}`, setting_value: meta.text }] : []),
    { setting_key: `ivr.audio_voice.${key}`, setting_value: meta.voice },
  ]);
  rmSync(pendingWav(key), { force: true });
  rmSync(pendingMeta(key), { force: true });
  return { key, file, text: meta.text, voice: meta.voice, active: true, scope: 'prod', has_backup: hasBackup };
}

// Promote the dev-only recording to production: copy its audio onto the live
// Yemot file and the dev text/voice into the live settings, snapshot the
// replaced version for undo, then clear the dev override (dev now matches prod).
//
// Dev and production have SEPARATE databases (and one shared phone system). The
// live file AND production's settings row must change together: a file with no
// ivr.audio.<key> row is never played — the line reads the prompt's text instead.
// So a publish pressed on dev is carried out BY the production server
// (publishOnProduction → receivePublishedRecording there); dev then only mirrors
// the result into its own database so its page and line match right away.
export async function publishDevToProd(key, { adminId = null } = {}) {
  const { files } = manifest();
  const file = assertKey(key, files);
  const devAudio = await getSetting(`ivr.audio_dev.${key}`);
  const devText = (await getSetting(`ivr.audio_text_dev.${key}`)) || '';
  if (!devAudio && !devText) throw errors.validation('אין גרסת דמו לפרסום');
  // A demo version is a recording with its text, or a text alone (devFile null):
  // either way the text reaches production with the publish.
  const take = {
    devFile: devAudio || null,
    text: devText,
    voice: devAudio ? ((await getSetting(`ivr.audio_voice_dev.${key}`)) || manifest().voice) : null,
  };
  if (!DEV_SCOPE) return putTakeLive(key, take);

  const remote = await publishOnProduction(key, take, adminId);
  // Production is done. The copy into dev's own database is a convenience (the
  // nightly refresh brings the same rows anyway) — its failure must not read as a
  // failed publish and invite a second one.
  try {
    await putSettings(liveSettings(key, file, take));
  } catch (e) {
    console.error(`[recordings] published ${key} to production, dev mirror failed:`, e.message);
  }
  return { ...remote, key, file, scope: 'prod', dev: null };
}

// The settings a published take leaves behind: the live rows, and no dev override
// (dev now equals prod). A text-only take leaves the recording rows alone.
const liveSettings = (key, file, { devFile, text, voice }) => [
  ...(devFile ? [
    { setting_key: `ivr.audio.${key}`, setting_value: file },
    { setting_key: `ivr.audio_voice.${key}`, setting_value: voice },
  ] : []),
  ...(text ? [{ setting_key: `ivr.audio_text.${key}`, setting_value: text }] : []),
  { setting_key: `ivr.audio_dev.${key}`, setting_value: '' },
  { setting_key: `ivr.audio_text_dev.${key}`, setting_value: '' },
  { setting_key: `ivr.audio_voice_dev.${key}`, setting_value: '' },
];

// Put a demo take live and record it in THIS server's database — only ever run
// where that database is production's. A recording is copied onto the live file
// (the replaced version snapshotted first for the one-step undo); a text-only
// take just replaces the prompt's text.
async function putTakeLive(key, take) {
  const { files, texts, voice: defaultVoice } = manifest();
  const file = assertKey(key, files);
  let hasBackup = existsSync(backupWav(key));
  if (take.devFile) {
    const wavBuf = await downloadYemotWav(take.devFile);
    // Already live (a publish repeated after a lost answer)? Then leave the file
    // and, above all, the undo snapshot alone — it still holds the version before.
    const liveBuf = await downloadYemotWav(file).catch(() => null);
    if (!liveBuf || !liveBuf.equals(wavBuf)) {
      hasBackup = await snapshotCurrent(key);
      await uploadWavToYemot(file, wavBuf);
    }
  }
  await putSettings(liveSettings(key, file, take));
  return {
    key, file,
    text: (await getSetting(`ivr.audio_text.${key}`)) || texts[key] || '',
    voice: (await getSetting(`ivr.audio_voice.${key}`)) || defaultVoice,
    active: !!(await getSetting(`ivr.audio.${key}`)),
    scope: 'prod', has_backup: hasBackup, dev: null,
  };
}

// Dev side: ask production to publish. Nothing is changed here unless it succeeds.
async function publishOnProduction(key, take, adminId) {
  const { url, secret } = env.recordingsPublish;
  if (!url || !secret) {
    throw errors.validation('פרסום לפרודקשן אינו מוגדר בשרת הזה (RECORDINGS_PUBLISH_URL / RECORDINGS_PUBLISH_SECRET) — דבר לא פורסם');
  }
  let res;
  try {
    res = await fetch(`${url}/api/v1/internal/recordings/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-publish-secret': secret },
      body: JSON.stringify({ key, dev_file: take.devFile, text: take.text, voice: take.voice, admin_id: adminId }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (e) {
    // Refused outright = nothing happened. Anything else (timeout, dropped
    // connection) may have reached production, which finishes on its own.
    const refused = e.cause?.code === 'ECONNREFUSED';
    throw errors.validation(refused
      ? 'אין קשר לשרת הפרודקשן — דבר לא פורסם'
      : `לא התקבלה תשובה משרת הפרודקשן (${e.message}) — ייתכן שהפרסום הושלם. בדקו בעמוד ההקלטות של הפרודקשן; פרסום חוזר אינו מזיק`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw errors.validation(`הפרסום לפרודקשן נכשל: ${body?.error?.message || `HTTP ${res.status}`}`);
  }
  if (body?.key !== key) {
    throw errors.validation('התקבלה תשובה לא ברורה משרת הפרודקשן — ייתכן שהפרסום הושלם. בדקו בעמוד ההקלטות של הפרודקשן; פרסום חוזר אינו מזיק');
  }
  return body;
}

// Production side of a publish pressed on dev (the route checks the shared secret).
// The take must be THIS key's own demo file — no other path can be put live.
export async function receivePublishedRecording({ key, dev_file: devFile, text, voice } = {}) {
  if (DEV_SCOPE) throw errors.validation('זה אינו שרת הפרודקשן');
  const { files, voice: defaultVoice } = manifest();
  const file = assertKey(key, files);
  if (!file) throw errors.validation('הקלטה לא מוכרת');
  const t = String(text || '').trim();
  if (t.length > MAX_TEXT) throw errors.validation(`הטקסט ארוך מדי (עד ${MAX_TEXT} תווים)`);
  if (!devFile) { // text only
    if (!t) throw errors.validation('אין מה לפרסם');
    return putTakeLive(key, { devFile: null, text: t, voice: null });
  }
  if (String(devFile) !== devFileRef(file)) throw errors.validation('קובץ הדמו אינו תואם להקלטה');
  const v = String(voice || '').trim();
  if (v.length > 64) throw errors.validation('קול לא תקין');
  return putTakeLive(key, { devFile, text: t, voice: v || defaultVoice });
}

// Save just the prompt's text — no new audio. ivr.audio_text.<key> is the
// display + the source the neural voice is generated from. A prompt that HAS a
// recording, or a seeded ivr.<key> text row, is not affected at call time. A
// prompt with neither (newer ones) is read from this text by the line's own
// voice (router.js speak()), so for those a save IS heard on the next call.
export async function saveRecordingText(key, text) {
  assertKey(key);
  const t = String(text || '').trim();
  if (!t || t.length > MAX_TEXT) throw errors.validation(`נדרש טקסט (עד ${MAX_TEXT} תווים)`);
  // On dev the text is part of the demo version: kept across the nightly refresh
  // and sent to production by a publish, together with the recording if there is one.
  if (DEV_SCOPE) {
    const devAudio = await getSetting(`ivr.audio_dev.${key}`);
    // The same wording production already has, and no demo recording: nothing to
    // publish. Storing it anyway would leave a hidden row that turns into a stale
    // "demo text" the day production's wording changes.
    if (!devAudio && t === await prodTextOf(key)) {
      await putSettings([{ setting_key: `ivr.audio_text_dev.${key}`, setting_value: '' }]);
      return { key, text: t, scope: 'dev', dev: null };
    }
    await putSettings([{ setting_key: `ivr.audio_text_dev.${key}`, setting_value: t }]);
    return {
      key, text: t, scope: 'dev',
      dev: { file: devAudio || null, text: t, voice: devAudio ? ((await getSetting(`ivr.audio_voice_dev.${key}`)) || manifest().voice) : null },
    };
  }
  await putSettings([{ setting_key: `ivr.audio_text.${key}`, setting_value: t }]);
  return { key, text: t, scope: 'prod' };
}

// Publish every dev override to production in one go. Per-key isolation so one
// failure doesn't block the rest; returns what happened to each.
export async function publishAllDevToProd({ adminId = null } = {}) {
  const { files } = manifest();
  const results = [];
  for (const key of Object.keys(files)) {
    // Exactly the rows the page shows as a demo version (listRecordings).
    if (!(await getSetting(`ivr.audio_dev.${key}`))) {
      const devText = await getSetting(`ivr.audio_text_dev.${key}`);
      if (!devText || devText === await prodTextOf(key)) continue;
    }
    try {
      results.push({ ...(await publishDevToProd(key, { adminId })), ok: true });
    } catch (e) {
      results.push({ key, ok: false, error: e.message });
    }
  }
  if (!results.length) throw errors.validation('אין גרסאות דמו לפרסום');
  return results;
}

// Throw the dev-only override away — the dev line falls back to the prod recording.
export async function discardDevOverride(key) {
  assertKey(key);
  if (!(await getSetting(`ivr.audio_dev.${key}`)) && !(await getSetting(`ivr.audio_text_dev.${key}`))) throw errors.validation('אין גרסת דמו');
  await putSettings([
    { setting_key: `ivr.audio_dev.${key}`, setting_value: '' },
    { setting_key: `ivr.audio_text_dev.${key}`, setting_value: '' },
    { setting_key: `ivr.audio_voice_dev.${key}`, setting_value: '' },
  ]);
  return { key, dev: null };
}

// Download one Yemot file (any ref, e.g. '99/100' live or '98/100' dev).
async function downloadYemotWav(file) {
  if (!file) throw errors.validation('הקלטה לא מוכרת');
  const url = 'https://www.call2all.co.il/ym/api/DownloadFile'
    + `?token=${encodeURIComponent(yemotToken())}&path=${encodeURIComponent(`ivr2:/${file}.wav`)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw errors.validation(`הורדה מימות נכשלה (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf[0] === 0x7b) { // '{' — Yemot returns a JSON error body instead of WAV bytes
    const j = JSON.parse(buf.toString('utf8'));
    throw errors.validation(`ימות: ${j.message || j.responseStatus || 'שגיאה'}`);
  }
  return buf;
}

// The recording as stored on Yemot, for in-page playback (proxied because the
// Yemot URL embeds the API token). On the dev line a dev override, if present,
// is what the admin should hear — so playback follows the same scope as calls.
export async function fetchRecordingAudio(key) {
  const { files } = manifest();
  const prodFile = assertKey(key, files);
  let file = prodFile;
  if (DEV_SCOPE) {
    const devAudio = await getSetting(`ivr.audio_dev.${key}`);
    if (devAudio) file = devAudio;
  }
  return downloadYemotWav(file);
}
