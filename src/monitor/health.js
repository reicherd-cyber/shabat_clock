// Health monitor: DB, MQTT broker, this server process, and every enabled Shelly
// — with self-healing. Born 2026-07-18 after a Shelly firmware panic turned two
// relays off with no trace: the device was "online" the whole time, nothing in
// the log, and nobody knew until the lights were found off.
//
// Each minute it probes and keeps an in-memory snapshot (exposed on the admin
// monitoring endpoint) plus an incident ring buffer. Incidents also land in
// device_events and email the superadmins. Self-heal actions:
//  - Shelly heap critically low (panics follow) → controlled Shelly.Reboot;
//    restore_last (set on every channel) brings the outputs back as they were.
//  - Device answers RPC while flagged offline → flip is_online back on (a missed
//    MQTT birth message otherwise mutes its schedules forever).
//  - DB / broker outages and process bloat can't be healed from in here (pm2 owns
//    the process, mqtt.js auto-reconnects) — they alert instead.
// Active healing + email run only on the primary instance (config/role.js) so a dev
// server sharing the prod DB observes without double-rebooting devices.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isPrimary } from '../config/role.js';
import { query } from '../db/pool.js';
import { brokerConnected } from '../mqtt/client.js';
import { shellyCall, shellySetBootSafe } from '../services/shelly.js';
import { sendImmediateCommand } from '../services/commands.js';
import { scheduleDueBetween, catchUpDevice } from '../scheduler/tick.js';
import { sendEmail } from '../services/email.js';
import { getSetting, putSettings } from '../services/settings.js';
import { describeReset, RESET_HEADLINE } from './reset-reason.js';
import { maybeAutoUpdate, fwProbeFailed } from './fw-update.js';
import { learnOnPower, worthSaving, idleCandidates, judgeLoads, trackDeadOnsets, DEAD_RELAY_PROBES, IDLE_PROBES_TO_LEARN, REBOOT_MIN_WATCHED } from './dead-relay.js';

// The reboot safety net trusts the pre-reboot output snapshot only if it is
// this fresh — a snapshot from before a blind window (filtered line, broker
// hiccup) may predate a schedule that switched the channel off on purpose.
const SNAPSHOT_FRESH_MS = 3 * 60_000; // ≥ one skipped pass + a slow pass
const PROBE_CONCURRENCY = 4;          // ten unreachable units at 5 s each must not serialise into a minute
// Low-RAM self-heal needs a streak, not one sample: TLS reconnect bursts on a
// flapping line and OTA checks are realistic one-minute dips.
const LOW_RAM_STREAK = 3;
const LOW_RAM_MIN_UPTIME_S = 300;

const CHECK_INTERVAL_MS = 60_000;
const RAM_CRITICAL_BYTES = 30_000;      // healthy Pro 2 idles ~120k free; panics start near zero
const TEMP_CRITICAL_C = 80;             // Shelly hardware self-protects ~95° — warn well before
const UNREACHABLE_AFTER = 15;           // consecutive probe failures before it's an incident + offline flip
const EMAIL_AFTER = 15;                 // minutes a problem must persist before any email leaves
const HEAP_WARN_BYTES = 512 * 1024 * 1024;
const ALERT_COOLDOWN_MS = 6 * 3600_000; // one email per incident kind per subject per 6h
const REBOOT_COOLDOWN_MS = 6 * 3600_000;
const INCIDENTS_KEPT = 30;

const active = isPrimary;

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
// device_id → per-unit probe memory: {failures, lastUptime, lastOutputs, expectReboot,
// lastRebootAt} from checkShelly, plus verifyLoads' learned (Map ch→W),
// deadProbes/deadAlerted/deadRebootProbe/lastDeadRebootAt/deadHwAlerted,
// lastSwitchErrors — all initialised lazily with ??=, lost on restart (dead
// onsets are the exception: they live in relays.dead_since).
const deviceState = new Map();
// An installer-started firmware update reboots the unit on purpose (services/shellyAp.js
// fwUpdateStart): told here, the next probe files no "unexpected reboot" incident.
export function markExpectedReboot(deviceId) {
  const st = deviceState.get(Number(deviceId));
  if (st) st.expectReboot = true;
}
const alertTimes = new Map();  // incident key → last email epoch ms
const incidents = [];          // newest first, capped at INCIDENTS_KEPT
let dbFailures = 0;
let brokerFailures = 0;
let snapshot = null;
let timer = null;

function recordIncident(kind, subject, detail) {
  incidents.unshift({ at: new Date().toISOString(), kind, subject, detail });
  incidents.length = Math.min(incidents.length, INCIDENTS_KEPT);
  console.error(`[health] ${kind} — ${subject}: ${detail}`);
}

// Routine events — a device rebooting (power cut / manual off-on), our own
// scheduled reboots, and successful firmware updates — are the bulk of the
// inbox and not actionable one by one. They accumulate in alert_digest and go
// out as ONE daily summary (runAlertDigest, fired from the scheduler at
// alerts.digest_hour). Everything else is a problem and emails immediately.
const DIGEST_KINDS = new Set(['reboot', 'autoreboot', 'fw']);
// Server/infra alerts are singletons (one server) — coalescing is meaningless,
// and they fire exactly when the process is unhealthy and apt to restart, so
// they must NOT sit in a buffer (and must not depend on a DB read to decide).
// Always sent immediately and synchronously, like the original code.
const INFRA_KINDS = new Set(['db_down', 'broker_down', 'server_heap']);
// Burst coalescing for immediate per-device problem alerts: a shared cause
// (broker blip → everyone unreachable) trips the units in the SAME monitor
// pass, so they land within seconds; buffer briefly and, if ≥ alerts.coalesce_min
// devices share the event kind, send one combined email instead of a storm.
// Short window: long enough for one pass (slow when units are unreachable),
// short enough that a lone alert is barely delayed.
const COALESCE_WINDOW_MS = 30_000;
const pendingImmediate = new Map(); // kind → [{ key, subject, text }]
const flushTimers = new Map();      // kind → timeout

const kindOf = (key) => String(key).split(':')[0];
const deviceIdOf = (key) => { const m = /:(\d+)/.exec(key); return m ? Number(m[1]) : null; };

async function superadminEmails() {
  const admins = await query("SELECT email FROM admins WHERE is_active = TRUE AND role = 'superadmin'");
  return admins.map((a) => a.email).filter(Boolean);
}

// Returns true only if the send actually went out (callers that persist state
// — the digest stamp — must not record success on a swallowed failure).
async function emailAdmins(subject, text, ref) {
  try {
    const emails = await superadminEmails();
    await Promise.all(emails.map((email) =>
      sendEmail({ to: email, subject: `שעון שבת — ${subject}`, text, kind: 'health_alert', ref })));
    return true;
  } catch (e) {
    console.error('[health] alert email failed:', e.message);
    return false;
  }
}

async function queueDigest(key, kind, subject, text) {
  await query(
    'INSERT INTO alert_digest (alert_key, kind, device_id, subject, body) VALUES (?,?,?,?,?)',
    [String(key).slice(0, 191), kind.slice(0, 64), deviceIdOf(key), subject.slice(0, 255), text],
  ).catch((e) => console.error('[health] alert_digest insert:', e.message));
}

function queueImmediate(kind, key, subject, text) {
  if (!pendingImmediate.has(kind)) pendingImmediate.set(kind, []);
  pendingImmediate.get(kind).push({ key, subject, text });
  if (!flushTimers.has(kind)) {
    const t = setTimeout(() => { flushImmediate(kind).catch((e) => console.error('[health] alert flush:', e.message)); }, COALESCE_WINDOW_MS);
    t.unref?.();
    flushTimers.set(kind, t);
  }
}

async function flushImmediate(kind) {
  flushTimers.delete(kind);
  const items = pendingImmediate.get(kind) ?? [];
  pendingImmediate.delete(kind);
  if (!items.length) return;
  // The batch is already removed above; a throwing settings read must not drop
  // it (the 6h cooldown would then swallow the retries). Fall back to the floor.
  let min = 2;
  try { min = Math.max(2, Number(await getSetting('alerts.coalesce_min', '2')) || 2); } catch { /* keep floor */ }
  if (items.length >= min) {
    const subject = `${items.length} התראות מאותו סוג`;
    const text = `${items.length} מכשירים עם אותה התראה בטווח של כ-30 שניות:\n\n`
      + items.map((it) => `• ${it.subject}`).join('\n')
      + `\n\n―――――――――――\nפירוט מלא:\n\n`
      + items.map((it) => it.text).join('\n\n―――\n\n');
    await emailAdmins(subject, text, `coalesced:${kind}`);
  } else {
    for (const it of items) await emailAdmins(it.subject, it.text, it.key);
  }
}

export async function alertAdmins(key, subject, text) {
  if (!active()) return;
  const last = alertTimes.get(key) ?? 0;
  if (Date.now() - last < ALERT_COOLDOWN_MS) return;
  alertTimes.set(key, Date.now());
  const kind = kindOf(key);
  // Infra alerts: send now, synchronously, before anything DB-dependent — the
  // DB itself may be what's down.
  if (INFRA_KINDS.has(kind)) { await emailAdmins(subject, text, key); return; }
  // Kill switch (alerts.digest_enabled=0): full revert to the old behavior —
  // one immediate email per event, no digest and no coalescing. Defaults to on;
  // a failed settings read must not silently disable alerting, so assume on.
  let digestOn = true;
  try { digestOn = (await getSetting('alerts.digest_enabled', '1')) !== '0'; } catch { /* keep on */ }
  if (!digestOn) { await emailAdmins(subject, text, key); return; }
  if (DIGEST_KINDS.has(kind)) return queueDigest(key, kind, subject, text);
  return queueImmediate(kind, key, subject, text);
}

// Daily summary of the routine events that accumulated in alert_digest — fired
// from the scheduler at alerts.digest_hour (Asia/Jerusalem). Sends everything
// still unsent (≈ the previous day) as one email grouped by event kind, then
// stamps the rows. Primary-only, like every other email path here.
const DIGEST_HEADING = {
  reboot: 'אתחול מכשיר (הפסקת חשמל או כיבוי/הדלקה ידניים)',
  autoreboot: 'אתחול יזום (תחזוקה)',
  fw: 'עדכון קושחה',
};
// `today` is the Jerusalem day string the caller is settling. The day is
// recorded in settings (alerts.last_digest_day) AFTER a confirmed send, so the
// job survives restarts (an in-memory flag reset would re-fire a same-day
// "daily" digest) and never marks a day done on a failed send (which would drop
// that day's summary). A send failure leaves the rows unsent and the day
// unmarked — the next tick retries.
export async function runAlertDigest(today) {
  if (!active()) return { ok: false, count: 0 };
  const rows = await query(
    `SELECT ad.id, ad.kind, ad.subject, ad.body
       FROM alert_digest ad
      WHERE ad.sent_at IS NULL ORDER BY ad.kind, ad.id`,
  ).catch((e) => { console.error('[health] alert_digest read:', e.message); return null; });
  if (rows === null) return { ok: false, count: 0 }; // DB read failed — retry next tick
  if (!rows.length) { await markDigestDay(today); return { ok: true, count: 0 }; }

  const byKind = new Map();
  for (const r of rows) {
    if (!byKind.has(r.kind)) byKind.set(r.kind, []);
    byKind.get(r.kind).push(r);
  }
  const sections = [];
  for (const [kind, items] of byKind) {
    const heading = DIGEST_HEADING[kind] ?? kind;
    // Each entry keeps its own subject (reset reason / fw version) and body
    // (relay recovery result, advice) — the summary must not reduce an event to
    // a bare device name. Body indented under its subject.
    const lines = items.map((it) => {
      const body = String(it.body ?? '').trim();
      const indented = body ? '\n' + body.split('\n').map((l) => `    ${l}`).join('\n') : '';
      return `  • ${it.subject}${indented}`;
    });
    sections.push(`${heading} — ${items.length}:\n${lines.join('\n\n')}`);
  }
  const subject = `סיכום יומי — ${rows.length} אירועי שגרה`;
  const text = `סיכום אירועי השגרה מאז הסיכום הקודם (${rows.length} אירועים):\n\n`
    + sections.join('\n\n')
    + '\n\nתקלות (חום, ממסר מת, מכשיר שלא מגיב וכו\') נשלחות מיד ואינן כאן.';
  const ok = await emailAdmins(subject, text, 'digest');
  if (!ok) return { ok: false, count: rows.length }; // leave rows unsent, don't mark the day

  const ids = rows.map((r) => r.id);
  await query(`UPDATE alert_digest SET sent_at = UTC_TIMESTAMP() WHERE id IN (${ids.map(() => '?').join(',')})`, ids)
    .catch((e) => console.error('[health] alert_digest stamp:', e.message));
  await markDigestDay(today);
  return { ok: true, count: rows.length };
}

async function markDigestDay(today) {
  if (!today) return;
  await putSettings([{ setting_key: 'alerts.last_digest_day', setting_value: String(today) }])
    .catch((e) => console.error('[health] digest day mark:', e.message));
}

// Passive mode (a dev server on the shared prod DB) must not leave marks — its
// observations go through the wrong broker and would be false alarms.
const deviceEvent = (deviceId, event, payload) => (!active() ? Promise.resolve() : query(
  'INSERT INTO device_events (device_id, event, payload) VALUES (?,?,?)',
  [deviceId, event, JSON.stringify(payload)],
).catch((e) => console.error('[health] device_events insert:', e.message)));

// ── per-Shelly probe ────────────────────────────────────────

const fmtDuration = (s) => {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} ימים ו-${h} שעות` : h ? `${h} שעות ו-${m} דקות` : `${m} דקות`;
};
const onOff = (b) => (b ? 'פועל' : 'כבוי');

// After an unexpected reboot: did every relay come back the way it was? The
// email used to assert "restored (restore_last)" as fixed text — device-side
// state changes are never logged, so nobody could tell. Now the outputs seen a
// probe earlier are compared with the ones seen now, each channel's boot
// config (restore_last + detached input) is re-checked and re-set, and — the
// safety net added after the 2026-10-10 power cut — a channel that was ON and
// came back OFF is switched back on by the server, unless one of its schedules
// was due in the reboot minute (then the OFF is the schedule's, not the cut's).
// The re-apply goes through the normal command path (source 'system'), so it
// shows in history and is meter-verified like any other order.
async function verifyRebootOutputs(device, before, after, { lastProbeAt = null } = {}) {
  const now = Date.now();
  const blindMs = lastProbeAt ? now - lastProbeAt : Infinity;
  const snapshotFresh = blindMs <= SNAPSHOT_FRESH_MS;
  const relays = await query(
    'SELECT id, relay_no, name FROM relays WHERE device_id = ? AND deleted_at IS NULL ORDER BY relay_no', [device.id],
  ).catch(() => []);
  const relayAt = (ch) => relays.find((r) => r.relay_no === ch + 1);
  const nameOf = (ch) => relayAt(ch)?.name ?? `ערוץ ${ch + 1}`;

  const fixedChannels = [];
  for (let ch = 0; ch < after.length; ch++) {
    const fixed = await shellySetBootSafe(device, ch + 1).catch((e) => { console.error('[health] boot-safe set failed:', e.message); return []; });
    if (fixed.length) fixedChannels.push(ch + 1);
  }

  const changed = [];
  const restored = [];
  const lines = [];
  for (let ch = 0; ch < after.length; ch++) {
    const b = before?.[ch], a = after[ch];
    if (typeof b === 'boolean' && b !== a) {
      changed.push({ channel: ch + 1, name: nameOf(ch), before: onOff(b), after: onOff(a) });
      const relay = relayAt(ch);
      // Re-apply ON only when the "before" is fresh (a snapshot older than
      // SNAPSHOT_FRESH_MS may predate a legitimate schedule OFF), no schedule
      // switched this channel anywhere in the blind window, and nobody turned
      // it off by hand since the snapshot — an explicit OFF must win over the net.
      if (b && !a && relay && active() && snapshotFresh) {
        const since = new Date(lastProbeAt - 60_000);
        const due = await scheduleDueBetween(relay.id, since, new Date(now + 60_000)).catch(() => true); // unsure → don't touch
        const manualOff = await query(
          `SELECT 1 FROM commands WHERE relay_id = ? AND action = 'off' AND source <> 'system' AND status = 'acked'
             AND requested_at > ? LIMIT 1`, [relay.id, new Date(Math.min(since.getTime(), now - 5 * 60_000)).toISOString().slice(0, 19).replace('T', ' ')],
        ).then((r) => r.length > 0).catch(() => true);
        if (!due && !manualOff) {
          const r = await sendImmediateCommand({ relayId: relay.id, action: 'on', source: 'system' }).catch((e) => ({ status: 'failed', fail_reason: e.message }));
          restored.push({ channel: ch + 1, name: relay.name, ok: r.status === 'acked', verify: r.verify ?? null });
        }
      }
    }
    lines.push(`• ${nameOf(ch)}: ${onOff(a)}${typeof b === 'boolean' ? (b === a ? ' (כמו לפני האתחול)' : ` (לפני האתחול: ${onOff(b)})`) : ''}`);
  }

  let text;
  if (!after.length) {
    text = 'מצב הממסרים אחרי האתחול לא נקרא — יש לבדוק ידנית.';
  } else if (!before) {
    text = `מצב הממסרים אחרי האתחול (המצב שלפני לא ידוע — השרת עלה לאחרונה):\n${lines.join('\n')}`;
  } else if (changed.length) {
    text = `שימו לב: ${changed.length} ממסרים לא חזרו למצבם שלפני האתחול:\n${lines.join('\n')}\n(אם תזמון היה אמור לפעול באותה דקה — השינוי תקין.)`;
  } else {
    text = `כל הממסרים חזרו למצבם שלפני האתחול:\n${lines.join('\n')}`;
  }
  if (restored.length) {
    text += `\n\nהשרת הדליק מחדש את הערוצים שכבו באתחול (לא היה תזמון באותה דקה): ${restored.map((r) => `${r.name} — ${r.ok ? 'הודלק' : 'נכשל'}`).join('; ')}.`;
  } else if (changed.some((c) => c.before === 'פועל' && c.after === 'כבוי') && !snapshotFresh) {
    text += `\n\nלא בוצע שחזור אוטומטי: המצב "לפני" נקרא לפני ${fmtDuration(Math.round(blindMs / 1000))} (המכשיר לא ענה בינתיים), ולכן ייתכן שתזמון כיבה את הערוץ בצדק. ההשלמה לפי התזמונים (catch-up) תטפל בזה.`;
  }
  if (fixedChannels.length) {
    text += `\n\nהגדרות האתחול (restore_last / ניתוק הכניסה) היו חסרות בערוצים ${fixedChannels.join(', ')} והוחזרו כעת.`;
  }
  return { changed, restored, fixedChannels, text };
}

// Is the relay REALLY switched? (dead-relay.js has the why and the rules.)
// Learns each channel's ON draw, flags "every loaded channel ON yet nothing
// flows" after DEAD_RELAY_PROBES minutes, reboots the unit once (restore_last
// brings the outputs back), and if the outputs are still dead after that
// reboot calls it hardware. Firmware error flags on a channel (overvoltage,
// overpower, overtemp…) are recorded when they appear.
async function verifyLoads(device, st, health, channels, alert) {
  const metered = channels.filter((c) => c && c.apower !== null);
  if (!metered.length) return;
  const relays = await query(
    'SELECT id, relay_no, name, on_power_w, on_idle_probes, dead_since FROM relays WHERE device_id = ? AND deleted_at IS NULL', [device.id],
  ).catch((e) => { console.error('[health] relays read:', e.message); return []; });
  const byCh = new Map(relays.map((r) => [r.relay_no - 1, r]));
  const stored = new Map(relays.map((r) => [r.relay_no - 1, r.on_power_w == null ? null : Number(r.on_power_w)]));
  const idles = new Set(relays.filter((r) => Number(r.on_idle_probes) >= IDLE_PROBES_TO_LEARN).map((r) => r.relay_no - 1));

  // The learned draw drifts in memory every probe; the DB copy is refreshed once
  // the drift amounts to >5% (a per-minute UPDATE for a 0.1W wobble is churn).
  // A NULL in the DB wins over memory — a fresh row (re-register, admin reset)
  // starts over rather than inheriting the old load's number.
  // updated_at is the humans' column (action-log convention) — learning isn't an edit.
  st.learned ??= new Map();
  const learned = new Map();
  for (const c of metered) {
    const r = byCh.get(c.ch);
    if (!r) continue;
    const prev = stored.get(c.ch) == null ? null : (st.learned.get(c.ch) ?? stored.get(c.ch));
    const next = learnOnPower(prev, c.on, c.apower);
    st.learned.set(c.ch, next);
    learned.set(c.ch, next);
    if (worthSaving(stored.get(c.ch), next) && active()) {
      await query('UPDATE relays SET on_power_w = ? WHERE id = ?', [next, r.id]).catch(() => {});
    }
  }
  // Thermostat evidence accumulates per relay; the count is capped at the
  // threshold so a long-known urn doesn't cost an UPDATE a minute forever.
  for (const ch of idleCandidates(metered, learned)) {
    const r = byCh.get(ch);
    const n = Number(r.on_idle_probes) + 1;
    if (n >= IDLE_PROBES_TO_LEARN) idles.add(ch);
    if (n <= IDLE_PROBES_TO_LEARN && active()) {
      await query('UPDATE relays SET on_idle_probes = ? WHERE id = ?', [n, r.id]).catch(() => {});
    }
  }

  // When did each channel enter its ON-and-no-flow state? A rail drop silences
  // every channel in the same instant; wall switches are flipped one at a time
  // (dead-relay.js droppedTogether). Onsets live in relays.dead_since so a
  // restart neither forgets them nor stamps every already-dead channel "now".
  const known = new Map(relays.filter((r) => r.dead_since).map((r) => [r.relay_no - 1, new Date(r.dead_since).getTime()]));
  const { onsets, changes } = trackDeadOnsets(known, metered, Date.now());
  if (active()) {
    for (const { ch, since } of changes) {
      const r = byCh.get(ch);
      if (r) await query('UPDATE relays SET dead_since = ? WHERE id = ?', [since == null ? null : new Date(since), r.id]).catch(() => {});
    }
  }

  const { watched, dead, together, allDead } = judgeLoads(metered, learned, idles, onsets);
  // The verdict and its parts, so a dead channel that raised nothing is
  // explainable on the admin page (too few watched? not all dead? not together?).
  health.unit_dead = allDead;
  health.dead_gate = { watched: watched.length, dead: dead.length, together };
  health.channels = metered.map((c) => ({
    ch: c.ch + 1, name: byCh.get(c.ch)?.name ?? null, on: c.on, apower: c.apower, current: c.current,
    expected_w: learned.get(c.ch), idles: idles.has(c.ch), dead: dead.includes(c.ch),
    dead_since: onsets.has(c.ch) ? new Date(onsets.get(c.ch)).toISOString() : null, errors: c.errors,
  }));

  const errored = metered.filter((c) => c.errors.length);
  const errKey = errored.map((c) => `${c.ch + 1}:${c.errors.join('+')}`).join(',');
  if (errKey !== (st.lastSwitchErrors ?? '')) {
    st.lastSwitchErrors = errKey;
    if (errKey) {
      recordIncident('switch_errors', device.name, errKey);
      await deviceEvent(device.id, 'error', { kind: 'switch_errors', channels: errored.map((c) => ({ ch: c.ch + 1, errors: c.errors })) });
    }
  }

  // One "dead streak" = consecutive all-dead probes. Per streak: one incident +
  // email at DEAD_RELAY_PROBES, one reboot as soon as the cooldown allows it
  // (not only on that exact probe), and one hardware verdict if the outputs are
  // still dead DEAD_RELAY_PROBES probes after the reboot. Probes the unit
  // misses while rebooting return before this point, so the streak survives them.
  if (!allDead) {
    st.deadProbes = 0; st.deadAlerted = false; st.deadRebootProbe = null; st.deadHwAlerted = false;
    return;
  }
  st.deadProbes = (st.deadProbes ?? 0) + 1;
  if (st.deadProbes < DEAD_RELAY_PROBES) return;
  const chList = dead.map((ch) => ch + 1);
  const names = dead.map((ch) => `${byCh.get(ch)?.name ?? `ערוץ ${ch + 1}`} (צפוי ~${Math.round(learned.get(ch))}W, נמדד ${metered.find((c) => c.ch === ch).apower}W / ${Math.round((metered.find((c) => c.ch === ch).current ?? 0) * 1000)}mA)`);
  const bullets = names.map((n) => `• ${n}`).join('\n');

  // Dead again within the cooldown of a reboot that had revived it: that IS the
  // hardware verdict — there is no second reboot to wait for.
  const recurrence = st.deadRebootProbe == null && st.lastDeadRebootAt != null
    && Date.now() - st.lastDeadRebootAt < REBOOT_COOLDOWN_MS;
  let rebootedNow = false;
  const rebootAllowed = watched.length >= REBOOT_MIN_WATCHED;
  if (st.deadRebootProbe == null && !recurrence && rebootAllowed && await tryReboot(device, st)) {
    st.deadRebootProbe = st.deadProbes;
    st.lastDeadRebootAt = Date.now();
    rebootedNow = true;
    await deviceEvent(device.id, 'error', { kind: 'auto_reboot_dead_relay', channels: chList });
  }

  if (!st.deadAlerted) {
    st.deadAlerted = true;
    recordIncident('relay_not_switching', device.name, names.join(', '));
    await deviceEvent(device.id, 'error', { kind: 'relay_not_switching', channels: chList, detail: names });
    const healed = rebootedNow
      ? '\n\nבוצע אתחול יזום למכשיר (המצב של הממסרים נשמר ומשוחזר אוטומטית). אם הצריכה לא חוזרת אחרי האתחול — תישלח התראה נוספת: תקלת חומרה.'
      : !rebootAllowed
        ? `\n\nלא בוצע אתחול אוטומטי: רק ${watched.length} ערוצים עם עומס היו דולקים — זה יכול להיות גם שני מתגי קיר שכובו יחד. אם זו באמת יחידה "מתה", נתקו וחברו חשמל ליחידה.`
        : '\n\nאתחול יזום יבוצע אוטומטית ברגע שתקופת הצינון מאתחול קודם תסתיים.';
    await alert(`deadrelay:${device.id}`, `המכשיר "${device.name}" — ממסרים דולקים אך לא מעבירים חשמל`,
      `במכשיר "${device.name}" (${device.device_uid}) הקושחה מדווחת שהממסרים הבאים דולקים, אבל כבר ${st.deadProbes} דקות לא זורם דרכם חשמל:\n${bullets}\n\nזה הדפוס של ממסר שלא נסגר פיזית (למשל נפילת מתח פנימית ביחידה) — המכשיר "עונה" אבל הצרכנים כבויים.${healed}`);
  }

  const stillDeadAfterReboot = st.deadRebootProbe != null && st.deadProbes >= st.deadRebootProbe + DEAD_RELAY_PROBES;
  if (!st.deadHwAlerted && (recurrence || stillDeadAfterReboot)) {
    st.deadHwAlerted = true;
    recordIncident('relay_hw_fault', device.name, `${recurrence ? 'dead again after reboot: ' : ''}${names.join(', ')}`);
    await deviceEvent(device.id, 'error', { kind: 'relay_hw_fault', recurrence, channels: chList, detail: names });
    const lead = recurrence
      ? `אתחול יזום החזיר את הממסרים לפעולה, אבל תוך פחות מ-${Math.round(REBOOT_COOLDOWN_MS / 3600_000)} שעות הם מתו שוב:`
      : 'גם אחרי אתחול יזום, הממסרים דולקים לפי הקושחה אך לא מעבירים חשמל:';
    await alert(`deadrelay-hw:${device.id}`, `המכשיר "${device.name}" — חשד לתקלת חומרה`,
      `${lead} (מכשיר "${device.name}", ${device.device_uid})\n${bullets}\n\nסביר שזו תקלת חומרה ביחידה (ספק כוח פנימי / ממסרים). מומלץ לנתק ולחבר חשמל ליחידה, ואם זה חוזר — להחליף אותה במסגרת האחריות.`);
  }
}

// A controlled Shelly.Reboot, at most once per REBOOT_COOLDOWN_MS per unit.
// The cooldown stamp and the "expect the uptime drop" flag are set only when
// the device accepted the call — a failed RPC must neither burn the cooldown
// nor swallow the next genuine crash as expected. restore_last on every
// channel is what makes a reboot safe: the outputs come back as they were.
async function tryReboot(device, st) {
  if (!active()) return false;
  // A firmware install is in progress (fw-update.js): a Shelly.Reboot mid-flash
  // is the one thing that can brick the unit — the install's own reboot clears
  // the symptom anyway.
  if (st.fw?.pending) return false;
  // The cooldown used to live only in memory — every deploy reset it, and a
  // unit in a dead streak got rebooted again after each restart. Seed it once
  // from the last automatic reboot the diary recorded.
  if (!st.rebootSeeded) {
    st.rebootSeeded = true;
    const [last] = await query(
      `SELECT created_at FROM device_events WHERE device_id = ? AND event = 'error'
         AND JSON_EXTRACT(payload, '$.kind') IN ('auto_reboot_low_ram', 'auto_reboot_dead_relay') ORDER BY id DESC LIMIT 1`, [device.id],
    ).catch(() => []);
    if (last) st.lastRebootAt = Math.max(st.lastRebootAt || 0, new Date(last.created_at).getTime());
  }
  if (Date.now() - st.lastRebootAt <= REBOOT_COOLDOWN_MS) return false;
  const ok = await shellyCall(device, 'Shelly.Reboot').then(() => true)
    .catch((e) => { console.error('[health] reboot failed:', e.message); return false; });
  if (ok) {
    st.lastRebootAt = Date.now();
    st.expectReboot = true;
  }
  return ok;
}

const AP_RETRY_MS = 60 * 60 * 1000; // hardening attempts while a unit is unstamped
const AP_RECHECK_MS = 24 * 60 * 60 * 1000; // a stamped unit: one Wifi.GetConfig a day — a hotspot switched on and left open is locked within a day

// One "ייתכן איפוס יצרן" mail per outage: stamped in device_events, judged against
// the unit's last contact — in-memory alert times would re-mail after a restart.
async function resetMailDue(device) {
  if (!device.last_seen_at) return false;
  const [recent] = await query('SELECT 1 AS ok FROM devices WHERE id = ? AND last_seen_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR', [device.id]).catch(() => []);
  if (!recent) return false;
  const [sent] = await query(
    "SELECT 1 AS ok FROM device_events WHERE device_id = ? AND event = 'reset_suspected' AND created_at > ? LIMIT 1",
    [device.id, device.last_seen_at]).catch(() => []);
  if (sent) return false;
  await query("INSERT INTO device_events (device_id, event, payload) VALUES (?,?,?)", [device.id, 'reset_suspected', JSON.stringify({ via: 'health' })]).catch(() => {});
  return true;
}

async function checkShelly(device) {
  const st = deviceState.get(device.id) ?? { failures: 0, lastUptime: null, lastOutputs: null, expectReboot: false, lastRebootAt: 0 };
  deviceState.set(device.id, st);
  const health = { id: device.id, name: device.name, reachable: false };
  // Muted device: incidents and device_events still record; only email is silenced.
  const alert = device.mute_alerts ? async () => {} : alertAdmins;

  let sys;
  try {
    sys = await shellyCall(device, 'Sys.GetStatus');
  } catch {
    st.failures += 1;
    health.failures = st.failures;
    // A unit that went silent after a firmware install still gets its verdict
    // (the deadline, the failure email, the fleet lock) — otherwise a bricked
    // or stuck unit would hold the lock and the verdict until it answered.
    if (active()) {
      await fwProbeFailed(device, st, { alert, deviceEvent, recordIncident })
        .catch((e) => console.error('[health] fw auto-update (unreachable):', e.message));
    }
    if (st.failures === UNREACHABLE_AFTER) {
      recordIncident('unreachable', device.name, `no RPC answer x${st.failures}`);
      await deviceEvent(device.id, 'error', { kind: 'health_unreachable', failures: st.failures });
    }
    // Email only when the outage has lasted EMAIL_AFTER minutes AND the
    // diagnosis pins it on OUR side — filter blocks and customer power/internet
    // outages live in the panel's disconnected table, not in the inbox.
    if (st.failures === EMAIL_AFTER) {
      const { diagnoseDevice } = await import('../services/device-diagnosis.js');
      const diag = await diagnoseDevice(device.id).catch(() => null);
      if (diag?.category === 'service') {
        await alert(`unreachable:${device.id}`, `המכשיר "${device.name}" לא מגיב — תקלה בשירות`,
          `בדיקת הבריאות לא מצליחה להגיע למכשיר "${device.name}" (${device.device_uid}) כבר ${st.failures} דקות, והאבחון מצביע על תקלה בצד שלנו: ${diag.text}`);
      } else if (diag?.verdict === 'went_silent_house_up' && await resetMailDue(device)) {
        // The house answers but the unit stopped trying to reach us: a unit that is
        // powered has, in all likelihood, been factory-reset by its button (it forgets
        // the Wi-Fi and the server and never tries again). Nothing on the server can
        // bring it back — the mail says so and hands over the re-install link. Only
        // for an outage that began recently (went_silent = it was connected within
        // the broker's window), once per outage — units dead for weeks stay in the
        // panel's disconnected table, and a server restart does not re-mail.
        const { env } = await import('../config/env.js');
        await alert(`reset:${device.id}`, `המכשיר "${device.name}" השתתק — ייתכן איפוס יצרן`,
          `המכשיר "${device.name}" (${device.device_uid}) לא מגיב כבר ${st.failures} דקות, אבל הבית מגיב לבדיקה. ${diag.text}\n\n`
          + 'אם המכשיר דולק — זה כמעט בוודאות איפוס יצרן בכפתור RESET: המכשיר שכח את ה-Wi-Fi ואת השרת ולא ינסה להתחבר שוב בעצמו. '
          + `הפתרון: התקנה מחדש במקום, עם קובץ התקנה למכשיר הזה:\n${env.publicUrl}/admin/devices?reinstall=${device.id}\n\n`
          + 'אם המכשיר כבוי — זו הפסקת חשמל למכשיר, והוא יתחבר לבד כשיחזור.');
      }
    }
    // The mirrored local Schedule jobs carry the schedule through an outage —
    // blind-firing into it only piles up failed commands. Flag it offline so
    // the scheduler records occurrences honestly (unverified_offline); self-heal
    // 2 below flips it back and reconciles on the first answer.
    if (st.failures >= UNREACHABLE_AFTER && device.is_online && active()) {
      await query('UPDATE devices SET is_online = FALSE WHERE id = ?', [device.id]);
      await deviceEvent(device.id, 'offline', { via: 'health_probe', failures: st.failures });
    }
    return health;
  }

  const wasOffline = !device.is_online;
  st.failures = 0;
  health.reachable = true;
  // Until stamped, once an hour per unit: close the unit's own open hotspot with
  // its password and switch off the factory reset by input (services/shellyAp.js,
  // the fleet rollout). A timed-out sweep is retried, not forgotten; the stamp ends
  // the retries. A stamped unit is re-checked once a day (one Wifi.GetConfig) so a
  // change in what "hardened" means rolls out on deploy, and a hotspot someone
  // switched on and left open is locked within a day, reconnect or not.
  const apWait = device.ap_secured_at ? AP_RECHECK_MS : AP_RETRY_MS;
  // A stamped unit's first re-check after a server start is spread over half an
  // hour across the fleet — not every unit on the first probe, racing the hello
  // passes of the reconnect. An unstamped unit gets its first probe pass after 1–5
  // minutes: activation and hello already harden the common cases, so the probe is
  // the retry, not a second full pass racing them on the same minute.
  if (st.apTriedAt === undefined) st.apTriedAt = Date.now() - apWait + (device.ap_secured_at ? Math.floor(Math.random() * 30 * 60 * 1000) : 60_000 + Math.floor(Math.random() * 4 * 60_000));
  if (active() && Date.now() - st.apTriedAt > apWait) {
    st.apTriedAt = Date.now();
    import('../services/shellyAp.js')
      .then(({ secureShellyAp }) => secureShellyAp(device, { reason: 'probe' }))
      .catch((e) => console.error(`[health] shelly-ap ${device.device_uid}:`, e.message));
  }
  // Once per unit per server lifetime: make every channel boot-safe. Units
  // that were offline when the fleet was fixed get it on their first probe.
  if (!st.bootSafeChecked && active()) {
    st.bootSafeChecked = true;
    (async () => {
      const fixed = [];
      for (let ch = 0; ch < (device.relay_count || 2); ch++) {
        const keys = await shellySetBootSafe(device, ch + 1).catch(() => []);
        if (keys.length) fixed.push({ channel: ch + 1, set: keys });
      }
      if (fixed.length) await deviceEvent(device.id, 'config', { kind: 'boot_safe_fixed', channels: fixed });
    })().catch((e) => console.error('[health] boot-safe audit:', e.message));
  }
  health.uptime_s = sys.uptime;
  health.ram_free = sys.ram_free;
  health.fw_update = sys.available_updates?.stable?.version ?? null;
  // Automatic firmware updates (fw-update.js): nightly window, weekdays only,
  // one unit at a time; the install's reboot is flagged expected below.
  if (active()) {
    health.fw_auto = await maybeAutoUpdate(device, st, sys, { alert, deviceEvent, recordIncident })
      .catch((e) => { console.error('[health] fw auto-update:', e.message); return null; });
  }

  // Channel outputs + temperatures ride Switch.GetStatus; probe failures on
  // missing channels end the scan quietly (mirrors the registration probe).
  // The outputs are remembered from probe to probe: after a reboot they are the
  // only record of what the relays were doing a minute earlier.
  health.temps = [];
  const outputs = [];
  const channels = []; // {ch, on, apower|null, current|null, errors[]} — metering only on PM models
  for (let ch = 0; ch < (device.relay_count || 2); ch++) {
    const s = await shellyCall(device, 'Switch.GetStatus', { id: ch }).catch(() => null);
    if (!s) break;
    if (typeof s.output === 'boolean') outputs[ch] = s.output;
    if (typeof s.temperature?.tC === 'number') health.temps.push(s.temperature.tC);
    channels[ch] = {
      ch, on: s.output === true,
      apower: typeof s.apower === 'number' ? s.apower : null,
      current: typeof s.current === 'number' ? s.current : null,
      errors: Array.isArray(s.errors) ? s.errors : [],
    };
  }

  // Uptime went backwards → the device rebooted behind our back. A reboot WE
  // commanded (self-heal below) is expected once and not an incident.
  if (st.lastUptime !== null && sys.uptime < st.lastUptime) {
    if (st.expectReboot) {
      st.expectReboot = false;
    } else {
      // reset_reason (see reset-reason.js) is the unit's own word on WHY —
      // a power cut and a firmware panic no longer read the same.
      const reset = describeReset(sys.reset_reason);
      recordIncident('unexpected_reboot', device.name, `uptime ${st.lastUptime}s → ${sys.uptime}s, reset_reason ${sys.reset_reason ?? '?'} (${reset.cat})`);
      const verdict = await verifyRebootOutputs(device, st.lastOutputs, outputs, { lastProbeAt: st.lastProbeAt ?? null });
      await deviceEvent(device.id, 'boot', {
        kind: 'unexpected_reboot', uptime: sys.uptime, prev_uptime: st.lastUptime,
        reset_reason: sys.reset_reason ?? null, reset_category: reset.cat,
        fw_update: health.fw_update,
        outputs_before: st.lastOutputs, outputs_after: outputs,
        changed: verdict.changed, restored: verdict.restored, restore_last_fixed: verdict.fixedChannels,
      });
      if (verdict.changed.length) {
        recordIncident('reboot_changed_outputs', device.name, verdict.changed.map((c) => `${c.name}: ${c.before}→${c.after}`).join(', '));
      }
      const advice = reset.cat === 'crash'
        ? `זו קריסה של הקושחה, לא בעיית חשמל. ${health.fw_update ? `קיים עדכון קושחה (${health.fw_update}) — מומלץ לעדכן.` : 'מומלץ לבדוק אם קיים עדכון קושחה.'}`
        : reset.cat === 'power'
          ? 'המכשיר לא קרס — החשמל אליו נותק. אם הלקוח כיבה והדליק אותו בכוונה (למשל אחרי מסך תקוע), זה יירשם בדיוק כך — כדאי לשאול. אחרת: לבדוק את יציבות החשמל באתר.'
          : 'מומלץ לבדוק את יציבות החשמל/קושחה.';
      // A reboot is routine (→ daily digest) only when the unit's own
      // reset_reason is a power event (cut / manual off-on / brownout) or a
      // software reset (fw update / commanded) AND every relay came back the way
      // it was. A firmware crash/watchdog (cat 'crash'), an unreported reason
      // ('unknown' — could be a panic), or ANY reboot that left a relay in a
      // different state is actionable and emails immediately — 'reboot-alert' is
      // not a digest kind, so it goes straight out (coalesced only in a burst).
      const routineReboot = (reset.cat === 'power' || reset.cat === 'software') && verdict.changed.length === 0;
      await alert(`${routineReboot ? 'reboot' : 'reboot-alert'}:${device.id}`, `המכשיר "${device.name}" אותחל — ${RESET_HEADLINE[reset.cat]}`,
        `המכשיר "${device.name}" (${device.device_uid}) אותחל מעצמו — היה פעיל ${fmtDuration(st.lastUptime)} לפני האתחול.\n\nסיבת האתחול לפי המכשיר: ${reset.he}.\n${advice}\n\n${verdict.text}`);
    }
  }
  st.lastUptime = sys.uptime;
  if (outputs.length) st.lastOutputs = outputs;
  st.lastProbeAt = Date.now();
  // Heartbeat: the scheduler fires backups only for units the probe touched in
  // the last few minutes (tick.js reachableForBackup) — is_online alone lies.
  if (active()) {
    await query('UPDATE devices SET last_seen_at = UTC_TIMESTAMP() WHERE id = ?', [device.id]).catch(() => {});
  }

  await verifyLoads(device, st, health, channels, alert);

  const hottest = Math.max(...health.temps, 0);
  if (hottest >= TEMP_CRITICAL_C) {
    recordIncident('high_temperature', device.name, `${hottest}°C`);
    await deviceEvent(device.id, 'error', { kind: 'high_temperature', tC: hottest });
    await alert(`temp:${device.id}`, `חום גבוה במכשיר "${device.name}"`,
      `טמפרטורת הממסר במכשיר "${device.name}" היא ${hottest}°C (סף: ${TEMP_CRITICAL_C}). בדקו עומס/אוורור.`);
  }

  // Self-heal 1: heap exhaustion precedes the panics that bit us — reboot on OUR
  // terms while it still answers. restore_last guarantees the outputs survive.
  st.lowRam = sys.ram_free != null && sys.ram_free < RAM_CRITICAL_BYTES ? (st.lowRam ?? 0) + 1 : 0;
  if (st.lowRam >= LOW_RAM_STREAK && sys.uptime >= LOW_RAM_MIN_UPTIME_S && await tryReboot(device, st)) {
    st.lowRam = 0;
    recordIncident('auto_reboot', device.name, `ram_free ${sys.ram_free}B < ${RAM_CRITICAL_BYTES}B`);
    await deviceEvent(device.id, 'error', { kind: 'auto_reboot_low_ram', ram_free: sys.ram_free });
    await alert(`autoreboot:${device.id}`, `אתחול יזום למכשיר "${device.name}"`,
      `זיכרון המכשיר "${device.name}" ירד ל-${sys.ram_free} בתים — בוצע אתחול יזום למניעת קריסה. המצב שוחזר אוטומטית.`);
    health.auto_rebooted = true;
  }

  // Self-heal 2: it answered, so an offline flag is stale (missed birth message)
  // — and a stale flag silently stops its schedules from firing. Recovery also
  // reconciles: the true channel states settle the occurrences recorded as
  // unverified_offline while the local jobs carried the schedule.
  if (wasOffline && active()) {
    await query('UPDATE devices SET is_online = TRUE, last_seen_at = UTC_TIMESTAMP() WHERE id = ?', [device.id]);
    await deviceEvent(device.id, 'online', { via: 'health_probe' });
    recordIncident('online_flag_healed', device.name, 'reachable while flagged offline');
    const { reconcileShellyDevice } = await import('../services/shelly-schedules.js');
    await reconcileShellyDevice(device).catch((e) => console.error('[health] reconcile:', e.message));
    await catchUpDevice(device.id, { reason: 'online_flag_healed' }).catch((e) => console.error('[health] catch-up:', e.message));
  }

  return health;
}

// ── one full pass ───────────────────────────────────────────

export async function healthTick() {
  const checkedAt = new Date().toISOString();

  // DB first — everything else reports through it.
  let db;
  const t0 = Date.now();
  try {
    await query('SELECT 1');
    db = { ok: true, latency_ms: Date.now() - t0 };
    dbFailures = 0;
  } catch (e) {
    dbFailures += 1;
    db = { ok: false, latency_ms: null };
    recordIncident('db_down', 'database', `${e.message} (x${dbFailures})`);
    if (dbFailures === EMAIL_AFTER) {
      // Resend rides HTTPS, so this can leave the building even with the DB down.
      await alertAdmins('db_down', 'מסד הנתונים לא מגיב',
        `שאילתת בדיקה נכשלת כבר ${dbFailures} דקות: ${e.message}`);
    }
    snapshot = { checked_at: checkedAt, db, broker_ok: brokerConnected(), server: serverHealth(), devices: [], incidents };
    return snapshot;
  }

  const brokerOk = brokerConnected();
  brokerFailures = brokerOk ? 0 : brokerFailures + 1;
  if (brokerFailures === UNREACHABLE_AFTER) {
    recordIncident('broker_down', 'mqtt broker', `disconnected x${brokerFailures}`);
  }
  if (brokerFailures === EMAIL_AFTER) {
    await alertAdmins('broker_down', 'ברוקר ה-MQTT מנותק',
      `השרת מנותק מהברוקר כבר ${brokerFailures} דקות — פקודות ותזמונים למכשירים לא יעבדו.`);
  }

  // Broker down → mqtt-transport probes would all fail and masquerade as device
  // incidents; the broker_down alert already covers them. LAN devices still probe.
  const devices = await query(
    `SELECT d.id, CONCAT(u.full_name, ' — ', d.name) AS name, d.device_uid, d.transport,
            d.ip_address, d.relay_count, d.is_online, d.mute_alerts, d.timezone, d.ap_secured_at, d.last_seen_at, d.fw_version
     FROM devices d JOIN users u ON u.id = d.user_id
     WHERE d.device_type = 'shelly' AND d.is_enabled = TRUE AND d.device_uid IS NOT NULL
       AND d.first_contact_pending = FALSE`,
  );
  const deviceHealth = [];
  const toProbe = [];
  for (const d of devices) {
    if (!brokerOk && d.transport === 'mqtt') continue;
    // Dev servers connect to a LOCAL broker the devices never dial — an mqtt
    // probe from here can only time out. Don't fake a verdict; label it.
    if (!active() && d.transport === 'mqtt') {
      deviceHealth.push({ id: d.id, name: d.name, prod_only: true });
      continue;
    }
    toProbe.push(d);
  }
  // Bounded concurrency: each unit has its own state (deviceState) so probes of
  // different units never share counters; a pass with many offline units now
  // takes ~15 s instead of a minute (which skipped the next pass and starved
  // the heartbeat every live unit's backups depend on).
  for (let i = 0; i < toProbe.length; i += PROBE_CONCURRENCY) {
    const chunk = toProbe.slice(i, i + PROBE_CONCURRENCY);
    const results = await Promise.allSettled(chunk.map((d) => checkShelly(d)));
    results.forEach((r, k) => {
      if (r.status === 'fulfilled') deviceHealth.push(r.value);
      else { console.error('[health] probe', chunk[k].id, r.reason?.message); deviceHealth.push({ id: chunk[k].id, name: chunk[k].name, reachable: false, error: r.reason?.message }); }
    });
  }

  const server = serverHealth();
  if (server.heap_used > HEAP_WARN_BYTES) {
    recordIncident('server_heap', 'server', `heapUsed ${Math.round(server.heap_used / 1048576)}MB`);
    await alertAdmins('server_heap', 'צריכת זיכרון גבוהה בשרת',
      `תהליך השרת צורך ${Math.round(server.heap_used / 1048576)}MB heap — ייתכן דלף זיכרון; pm2 יאתחל בקריסה, אך כדאי לבדוק.`);
  }

  snapshot = { checked_at: checkedAt, db, broker_ok: brokerOk, server, devices: deviceHealth, incidents };
  return snapshot;
}

function serverHealth() {
  const mem = process.memoryUsage();
  return {
    rss: mem.rss,
    heap_used: mem.heapUsed,
    uptime_s: Math.round(process.uptime()),
    loop_delay_ms: Math.round(loopDelay.mean / 1e6) || 0,
  };
}

export const healthSnapshot = () => snapshot;

let healthRunning = false;
export function startHealthMonitor() {
  if (timer) return;
  loopDelay.enable();
  // Overlap guard: ten unreachable units cost 50 s of RPC timeouts per pass;
  // a second pass on top double-counted failures and flipped units offline early.
  const run = async () => {
    if (healthRunning) { console.warn('[health] pass overrun — previous pass still running, skipping'); return; }
    healthRunning = true;
    try { await healthTick(); } catch (e) { console.error('[health] tick:', e.message); } finally { healthRunning = false; }
  };
  run();
  timer = setInterval(run, CHECK_INTERVAL_MS);
}
