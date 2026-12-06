// §1.1 schedule validation — single source of truth for IVR, web API and admin API —
// plus schedule CRUD with the version-bump + push side effect.
import { ApiError, errors } from '../config/errors.js';
import { query, withTransaction } from '../db/pool.js';
import { MINUTES_PER_WEEK, MINUTES_PER_DAY, DAY_NAMES_HE } from '../config/constants.js';
import { timeToMinutes, localParts, wallToUtc } from './time.js';
import { resolveScheduleAnchors, DEFAULT_REGION } from './zmanim.js';
import { HDate } from '@hebcal/core';
import { resolveHolidaySchedule, resolveYearlySchedule, hebOnceDate, hebPickDate, parseHolidayKeys, parseExclList } from './holidays.js';

// Holiday/yearly schedules resolve their next-occurrence dates+times; other
// types resolve anchored sides only. All mutate in place and validate anchors.
// A 'once' entered by HEBREW date (once_heb_day/month) resolves to the next
// occurrence; both sides share the date, and an OFF earlier than the ON rolls
// past midnight to the following day.
function resolveSchedule(s, opts) {
  if (s.repeat_type === 'holiday') return resolveHolidaySchedule(s, opts);
  if (s.repeat_type === 'yearly') return resolveYearlySchedule(s, opts);
  const hebOnce = s.repeat_type === 'once' && s.once_heb_day && s.once_heb_month;
  if (hebOnce) {
    // Stamp the resolved date only on the side(s) the schedule performs — an
    // off-only schedule must not grow a dateless ON side.
    const d = hebOnceDate(s.once_heb_day, s.once_heb_month, { tz: opts.tz, now: opts.now });
    if ((s.on_anchor && s.on_anchor !== 'clock') || s.on_time) s.on_date = d;
    if ((s.off_anchor && s.off_anchor !== 'clock') || s.off_time) s.off_date = d;
  }
  delete s.once_heb_day;
  delete s.once_heb_month;
  resolveScheduleAnchors(s, opts);
  if (hebOnce && s.on_time && s.off_time && s.on_date === s.off_date
    && timeToMinutes(s.off_time) <= timeToMinutes(s.on_time)) {
    const [y, mo, dd] = String(s.off_date).split('-').map(Number);
    const t = new Date(Date.UTC(y, mo - 1, dd + 1));
    s.off_date = `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
  }
  return s;
}

const mod = (n, m) => ((n % m) + m) % m;

// Per-schedule החרגה — same type choices as the schedule itself. Normalizes the
// incoming fields per excl_type; anything inconsistent (or a 'once' schedule,
// where exclusion is meaningless) clears the whole group.
function normalizeExclusionFields(s, { tz = 'Asia/Jerusalem', now = new Date() } = {}) {
  const type = ['yearly', 'once', 'holiday', 'weekly'].includes(s.excl_type) ? s.excl_type : null;
  const cal = s.excl_calendar === 'heb' ? 'heb' : s.excl_calendar === 'greg' ? 'greg' : null;
  const p0 = localParts(now, tz);
  const clear = () => {
    s.excl_type = null;
    s.excl_date = null;
    s.excl_end_date = null;
    s.excl_calendar = null;
    s.excl_holidays = null;
    s.excl_days = null;
  };
  const dropHebPicks = () => {
    delete s.excl_heb_day;
    delete s.excl_heb_month;
    delete s.excl_end_heb_day;
    delete s.excl_end_heb_month;
  };
  if (!type || s.repeat_type === 'once') {
    dropHebPicks();
    clear();
    return;
  }
  if (type === 'weekly') {
    const days = (Array.isArray(s.excl_days) ? s.excl_days : String(s.excl_days || '').split(','))
      .map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7);
    dropHebPicks();
    clear();
    if (!days.length) throw errors.validation('נדרש לבחור לפחות יום אחד להחרגה', { excl_days: '1-7' });
    s.excl_type = 'weekly';
    s.excl_days = [...new Set(days)].sort().join(',');
    return;
  }
  if (type === 'holiday') {
    const keys = parseHolidayKeys(s.excl_holidays); // throws when empty
    dropHebPicks();
    clear();
    s.excl_type = 'holiday';
    s.excl_holidays = keys.join(',');
    return;
  }
  // date ranges — 'yearly' (recurring, representative dates) or 'once' (concrete)
  if (cal === 'heb' && s.excl_heb_day && s.excl_heb_month) {
    if (type === 'once') {
      // Next occurrence of the from-pick; the to-pick resolves relative to it
      // (so אלול→תשרי wraps into the following year, not the past).
      s.excl_date = hebOnceDate(s.excl_heb_day, s.excl_heb_month, { tz, now });
      s.excl_end_date = s.excl_end_heb_day && s.excl_end_heb_month
        ? hebOnceDate(s.excl_end_heb_day, s.excl_end_heb_month, { tz, now: new Date(`${s.excl_date}T12:00:00Z`) })
        : s.excl_date;
    } else {
      s.excl_date = hebPickDate(s.excl_heb_day, s.excl_heb_month, p0, 'excl_heb');
      s.excl_end_date = s.excl_end_heb_day && s.excl_end_heb_month
        ? hebPickDate(s.excl_end_heb_day, s.excl_end_heb_month, p0, 'excl_end_heb')
        : s.excl_date;
    }
  }
  dropHebPicks();
  if (!cal || !s.excl_date) {
    clear();
    return;
  }
  const ymdRe = /^\d{4}-\d{2}-\d{2}/;
  if (!ymdRe.test(String(s.excl_date))) throw errors.validation('תאריך החרגה לא תקין', { excl_date: 'YYYY-MM-DD' });
  if (!s.excl_end_date) s.excl_end_date = s.excl_date;
  if (!ymdRe.test(String(s.excl_end_date))) throw errors.validation('תאריך החרגה לא תקין', { excl_end_date: 'YYYY-MM-DD' });
  if (type === 'once' && String(s.excl_end_date) < String(s.excl_date)) {
    throw errors.validation('תאריך הסיום של ההחרגה לפני תחילתה', { excl_end_date: 'after excl_date' });
  }
  s.excl_type = type;
  s.excl_calendar = cal;
  s.excl_holidays = null;
  s.excl_days = null;
}

// תוכנית החרגות — a list of date ranges (עברי/לועזי, recurring yearly or once),
// stored as JSON on every member row (see inExclusionRange). Hebrew picks
// resolve to representative dates exactly like the legacy fields. `undefined`
// = the field wasn't sent (PATCH) — leave the stored value alone.
function normalizeExclusionList(s, { tz = 'Asia/Jerusalem', now = new Date() } = {}) {
  if (s.excl_list === undefined) return;
  // Kept on every row type, once included: "the plan is silent on these days"
  // must hold for a one-time action too (the editor flags the contradiction).
  const items = parseExclList(s.excl_list);
  if (!items.length) {
    s.excl_list = null;
    return;
  }
  // the cap counts what the user entered — derived (replace-mode) items ride along
  if (items.filter((x) => !x?.derived).length > 40) throw errors.validation('עד 40 החרגות לתוכנית', { excl_list: 'max 40' });
  const p0 = localParts(now, tz);
  const ymdRe = /^\d{4}-\d{2}-\d{2}$/;
  const out = items.map((x) => {
    const derived = x?.derived ? { derived: true } : {};
    // weekday / שבת-וחגים items (same choices as a scheduler); the rest are date ranges
    if (x?.type === 'weekly') {
      const days = [...new Set((Array.isArray(x.days) ? x.days : String(x.days || '').split(',')).map(Number))]
        .filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort((a, b) => a - b);
      if (!days.length) throw errors.validation('בחרו לפחות יום אחד להחרגה', { excl_list: 'days 1-7' });
      return { type: 'weekly', days, ...derived };
    }
    if (x?.type === 'holiday') {
      return { type: 'holiday', holidays: parseHolidayKeys(x.holidays), ...derived };
    }
    const type = x?.type === 'once' ? 'once' : 'yearly';
    const cal = x?.calendar === 'greg' ? 'greg' : 'heb';
    let date = x?.date ? String(x.date).slice(0, 10) : null;
    let end = x?.end_date ? String(x.end_date).slice(0, 10) : null;
    if (cal === 'heb' && x?.heb_day && x?.heb_month) {
      if (type === 'once') {
        date = hebOnceDate(x.heb_day, x.heb_month, { tz, now });
        end = x.end_heb_day && x.end_heb_month
          ? hebOnceDate(x.end_heb_day, x.end_heb_month, { tz, now: new Date(`${date}T12:00:00Z`) })
          : date;
      } else {
        date = hebPickDate(x.heb_day, x.heb_month, p0, 'excl_heb');
        end = x.end_heb_day && x.end_heb_month ? hebPickDate(x.end_heb_day, x.end_heb_month, p0, 'excl_end_heb') : date;
      }
    }
    if (!date || !ymdRe.test(date)) throw errors.validation('תאריך החרגה לא תקין', { excl_list: 'date YYYY-MM-DD' });
    if (!end) end = date;
    if (!ymdRe.test(end)) throw errors.validation('תאריך החרגה לא תקין', { excl_list: 'end_date YYYY-MM-DD' });
    if (type === 'once' && end < date) {
      throw errors.validation('תאריך הסיום של ההחרגה לפני תחילתה', { excl_list: 'end_date after date' });
    }
    return { type, calendar: cal, date, end_date: end, ...derived };
  });
  s.excl_list = JSON.stringify(out);
}

// Pure rules 1–3. `schedule` fields: on_day_of_week, on_time "HH:MM", off_day_of_week,
// off_time, repeat_type, on_date "YYYY-MM-DD", off_date. For 'once', pass {tz, now}
// so ALREADY_PAST is judged in device-local time. Returns normalized copy.
export function validateScheduleRules(schedule, { tz = 'Asia/Jerusalem', now = new Date() } = {}) {
  const s = { ...schedule };
  const onMin = timeToMinutes(s.on_time);
  const offMin = timeToMinutes(s.off_time);

  if (s.repeat_type === 'once') {
    // One-sided is legal ("the light is already on — just turn it off at 22:30"):
    // a present side needs BOTH its date and a valid time; at least one side required.
    const hasOn = Boolean(s.on_time) || Boolean(s.on_date);
    const hasOff = Boolean(s.off_time) || Boolean(s.off_date);
    if (!hasOn && !hasOff) {
      throw errors.validation('once needs an ON and/or OFF side', { on_date: 'required', off_date: 'required' });
    }
    if (hasOn && (onMin == null || onMin >= MINUTES_PER_DAY || !s.on_date)) {
      throw errors.validation('ON side needs on_date and on_time HH:MM', { on_date: 'required', on_time: 'HH:MM' });
    }
    if (hasOff && (offMin == null || offMin >= MINUTES_PER_DAY || !s.off_date)) {
      throw errors.validation('OFF side needs off_date and off_time HH:MM', { off_date: 'required', off_time: 'HH:MM' });
    }
    s.on_day_of_week = null; // derived from the date at sync time
    s.off_day_of_week = null;
    if (!hasOn) { s.on_time = null; s.on_date = null; }
    if (!hasOff) { s.off_time = null; s.off_date = null; }
    // Either order is legal — ON→OFF (interval) or OFF→ON ("turn off tonight,
    // back on in the morning" for a normally-on device); only a zero-length
    // pair is meaningless.
    if (hasOn && hasOff && s.off_date === s.on_date && offMin === onMin) {
      throw new ApiError(400, 'ZERO_LENGTH_PAIR', 'ON and OFF are identical');
    }
    // ALREADY_PAST: the earliest event must be in the future, device-local.
    const p = localParts(now, tz);
    const pad = (n) => String(n).padStart(2, '0');
    const nowLocalKey = `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.hh)}:${pad(p.mm)}`;
    const keyOf = (date, min) => `${date}T${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
    const keys = [];
    if (hasOn) keys.push(keyOf(s.on_date, onMin));
    if (hasOff) keys.push(keyOf(s.off_date, offMin));
    if (keys.sort()[0] <= nowLocalKey) {
      throw new ApiError(400, 'ALREADY_PAST', 'first event time is in the past');
    }
  } else if (s.repeat_type === 'holiday' || s.repeat_type === 'yearly') {
    // Sides arrive with the resolved next-occurrence dates+times from their
    // resolver (ordering is guaranteed by construction — nothing to check).
    const hasOn = Boolean(s.on_time);
    const hasOff = Boolean(s.off_time);
    if (!hasOn && !hasOff) {
      throw errors.validation('holiday needs an ON and/or OFF side', { on_time: 'required', off_time: 'required' });
    }
    if (hasOn && (onMin == null || onMin >= MINUTES_PER_DAY || !s.on_date)) {
      throw errors.validation('ON side needs on_date and on_time HH:MM', { on_date: 'required', on_time: 'HH:MM' });
    }
    if (hasOff && (offMin == null || offMin >= MINUTES_PER_DAY || !s.off_date)) {
      throw errors.validation('OFF side needs off_date and off_time HH:MM', { off_date: 'required', off_time: 'HH:MM' });
    }
    s.on_day_of_week = null;
    s.off_day_of_week = null;
    if (!hasOn) { s.on_time = null; s.on_date = null; }
    if (!hasOff) { s.off_time = null; s.off_date = null; }
  } else {
    s.repeat_type = 'weekly';
    if (s.on_date || s.off_date) {
      throw errors.validation('weekly schedules must not carry dates', { on_date: 'must be null' });
    }
    // One-sided is legal here too ("every night turn off at 23:00", no ON side):
    // at least one side required; a present side needs a valid time.
    const hasOn = Boolean(s.on_time);
    const hasOff = Boolean(s.off_time);
    if (!hasOn && !hasOff) {
      throw errors.validation('weekly needs an ON and/or OFF side', { on_time: 'required', off_time: 'required' });
    }
    if (hasOn && (onMin == null || onMin >= MINUTES_PER_DAY)) {
      throw errors.validation('ON side needs on_time HH:MM', { on_time: 'HH:MM' });
    }
    if (hasOff && (offMin == null || offMin >= MINUTES_PER_DAY)) {
      throw errors.validation('OFF side needs off_time HH:MM', { off_time: 'HH:MM' });
    }
    const onDay = s.on_day_of_week == null ? null : Number(s.on_day_of_week);
    const offDay = s.off_day_of_week == null ? null : Number(s.off_day_of_week);
    if (hasOn && onDay != null && (onDay < 1 || onDay > 7)) {
      throw errors.validation('day of week must be 1–7', { on_day_of_week: '1-7' });
    }
    if (hasOff && offDay != null && (offDay < 1 || offDay > 7)) {
      throw errors.validation('day of week must be 1–7', { off_day_of_week: '1-7' });
    }
    if (hasOn && hasOff) {
      // Both sides present: the original pair rules — same-null-ness, non-zero cyclic length.
      if ((onDay == null) !== (offDay == null)) {
        throw errors.validation('days must both be set or both be null (daily)', { off_day_of_week: 'mismatch' });
      }
      if (onDay != null) {
        // Cyclic week: duration = (off − on) mod 10080, must be > 0. Wrap-around legal.
        const duration = mod((offDay * MINUTES_PER_DAY + offMin) - (onDay * MINUTES_PER_DAY + onMin), MINUTES_PER_WEEK);
        if (duration === 0) throw new ApiError(400, 'ZERO_LENGTH_PAIR', 'ON and OFF are identical');
      } else {
        // Daily pair: off before on = next-day off; only zero length rejected.
        const duration = mod(offMin - onMin, MINUTES_PER_DAY);
        if (duration === 0) throw new ApiError(400, 'ZERO_LENGTH_PAIR', 'ON and OFF are identical');
      }
    }
    s.on_day_of_week = hasOn ? onDay : null;
    s.off_day_of_week = hasOff ? offDay : null;
    if (!hasOn) s.on_time = null;
    if (!hasOff) s.off_time = null;
  }
  return s;
}

// Rule 4: relay must belong to the acting user, be enabled, and live. Same error for
// missing/deleted/foreign — don't leak existence.
async function requireRelay(conn, relayId, userId) {
  const [rows] = await conn.query(
    `SELECT r.*, d.id AS device_id2, d.timezone FROM relays r JOIN devices d ON d.id = r.device_id
     WHERE r.id = ? ${userId != null ? 'AND r.user_id = ?' : ''} AND r.deleted_at IS NULL AND r.is_enabled = TRUE`,
    userId != null ? [relayId, userId] : [relayId],
  );
  if (!rows[0]) throw errors.notFound('RELAY_NOT_FOUND', 'Relay not found');
  return rows[0];
}

// Bumps schedule_version + sets sync_status='pending' inside the caller's transaction;
// returns deviceIds for the post-commit push (§5.3). A demo device has no hardware
// to sync — it stays 'synced' so the panel never shows it waiting.
export async function bumpDevices(conn, deviceIds) {
  if (!deviceIds.length) return;
  await conn.query(
    `UPDATE devices SET schedule_version = schedule_version + 1,
            sync_status = IF(device_type = 'demo', 'synced', 'pending')
     WHERE id IN (${deviceIds.map(() => '?').join(',')})`,
    deviceIds,
  );
}

async function pushAfterCommit(deviceIds) {
  const { pushScheduleToDevice } = await import('../mqtt/client.js');
  for (const id of deviceIds) {
    pushScheduleToDevice(id).catch((e) => console.error(`schedule push to device ${id} failed:`, e.message));
  }
}

async function regionOf(conn, userId) {
  const [rows] = await conn.query('SELECT zmanim_region FROM users WHERE id = ?', [userId]);
  return rows[0]?.zmanim_region || DEFAULT_REGION;
}

// Resolve, validate and INSERT one schedule row inside the caller's transaction.
// Anchored sides (sunset±offset…) and dated types resolve to concrete wall
// times/dates first, so the clock-time rules apply unchanged. `fields` is
// normalized in place. Returns the new row id.
async function insertScheduleRow(conn, { relay, name, planId, fields, createdVia, actor }) {
  normalizeExclusionFields(fields, { tz: relay.timezone });
  normalizeExclusionList(fields, { tz: relay.timezone });
  resolveSchedule(fields, { region: await regionOf(conn, relay.user_id), tz: relay.timezone });
  const s = validateScheduleRules(fields, { tz: relay.timezone });
  const res = await conn.query(
    `INSERT INTO schedules (name, plan_id, plan_mode, user_id, relay_id, on_day_of_week, on_time, on_anchor, on_offset_min,
      off_day_of_week, off_time, off_anchor, off_offset_min,
      repeat_type, holidays, annual_date, annual_end_date, annual_calendar, excl_type, excl_date, excl_end_date, excl_calendar, excl_holidays, excl_days, excl_list, on_date, off_date, is_enabled, created_via, created_by, updated_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,TRUE,?,?,?)`,
    [name, planId, planId ? (fields.plan_mode ?? null) : null, relay.user_id, relay.id, s.on_day_of_week, s.on_time, s.on_anchor, s.on_offset_min,
      s.off_day_of_week, s.off_time, s.off_anchor, s.off_offset_min,
      s.repeat_type, s.repeat_type === 'holiday' ? (s.holidays ?? null) : null,
      s.repeat_type === 'yearly' ? (s.annual_date ?? null) : null,
      s.repeat_type === 'yearly' ? (s.annual_end_date ?? null) : null,
      s.repeat_type === 'yearly' ? (s.annual_calendar ?? null) : null,
      s.excl_type ?? null, s.excl_date ?? null, s.excl_end_date ?? null, s.excl_calendar ?? null,
      s.excl_holidays ?? null, s.excl_days ?? null, s.excl_list ?? null,
      s.on_date ?? null, s.off_date ?? null, createdVia, actor, actor],
  );
  return res[0].insertId;
}

export async function createSchedule({ userId, relayId, createdVia, actingUserId = userId, actor = null, ...fields }) {
  const deviceIds = [];
  let name = String(fields.name ?? '').trim().slice(0, 100);
  delete fields.name;
  // תוכנית membership: a client-minted token shared by all the plan's rows.
  const planId = /^[A-Za-z0-9_-]{1,32}$/.test(String(fields.plan_id ?? '')) ? String(fields.plan_id) : null;
  delete fields.plan_id;
  const result = await withTransaction(async (conn) => {
    const relay = await requireRelay(conn, relayId, actingUserId);
    await assertPlanIdFree(conn, planId, relay.user_id);
    // No name given → numbered default: plans count the user's OTHER plans
    // (stable across the member-row loop), plain rows count per relay.
    if (!name && planId) {
      const [cntRows] = await conn.query(
        'SELECT COUNT(DISTINCT plan_id) AS n FROM schedules WHERE user_id = ? AND plan_id IS NOT NULL AND plan_id <> ? AND deleted_at IS NULL',
        [relay.user_id, planId],
      );
      name = `תוכנית ${Number(cntRows[0].n) + 1}`;
    } else if (!name) {
      const [cntRows] = await conn.query(
        'SELECT COUNT(*) AS n FROM schedules WHERE relay_id = ? AND deleted_at IS NULL',
        [relayId],
      );
      name = `תזמון ${Number(cntRows[0].n) + 1}`;
    }
    const id = await insertScheduleRow(conn, { relay, name, planId, fields, createdVia, actor });
    deviceIds.push(relay.device_id);
    await bumpDevices(conn, deviceIds);
    return { id };
  });
  await pushAfterCommit(deviceIds);
  return result;
}

// One תוכנית scheduler (a single action) → the field sets of its rows: a weekly
// multi-day scheduler is one row per day, everything else one row.
//   { action:'on'|'off', repeat_type, time | anchor+offset_min,
//     days:[1..7] | daily, holidays:[keys], calendar:'heb'|'greg',
//     date (once/yearly civil), heb_day+heb_month (once/yearly Hebrew) }
// A dated scheduler (holiday / yearly / once) ALWAYS replaces the plan's
// all-year (weekly) schedulers on its days — a holiday behaves like a holiday,
// never like the Sunday it falls on (user decision 2026-10-22; the add/replace
// choice of migration 67 is gone, migration 74 recompiled existing plans).
// It compiles into derived exclusions on the WEEKLY rows (one item per dated
// scheduler, same shape as a user exclusion), so the engine, the calendar and
// the Shelly mirror need no new rule. Weekly schedulers have no mode (they ARE
// the all-year schedule). `sch.mode` from old clients is ignored.
export const schedulerMode = (sch) => (sch?.repeat_type && sch.repeat_type !== 'weekly' ? 'replace' : null);
export function derivedExclusions(schedulers) {
  const out = [];
  for (const sch of Array.isArray(schedulers) ? schedulers : []) {
    if (schedulerMode(sch) !== 'replace') continue;
    if (sch.repeat_type === 'holiday') out.push({ type: 'holiday', holidays: sch.holidays, derived: true });
    else if (sch.repeat_type === 'yearly' || sch.repeat_type === 'once') {
      const heb = sch.calendar === 'heb';
      out.push({
        type: sch.repeat_type, calendar: heb ? 'heb' : 'greg', derived: true,
        ...(heb
          ? { heb_day: sch.heb_day, heb_month: sch.heb_month,
            end_heb_day: sch.repeat_type === 'yearly' ? (sch.end_heb_day || sch.heb_day) : sch.heb_day,
            end_heb_month: sch.repeat_type === 'yearly' ? (sch.end_heb_month || sch.heb_month) : sch.heb_month }
          : { date: sch.date, end_date: sch.repeat_type === 'yearly' ? (sch.end_date || sch.date) : sch.date }),
      });
    }
  }
  return out;
}
// Two schedulers of one plan that contradict each other: opposite actions at
// the SAME moment on days they share (ON and OFF both at 18:00 on Sunday; ON
// at sunset−20 and OFF at sunset−20 on שבת). A dated scheduler never collides
// with a weekly one — it replaces it on its days (schedulerMode). Pure; the
// editor mirrors it (PlanEditor.jsx schedulerCollisions). Hebrew messages.
const daysOf = (s) => (s?.daily ? [1, 2, 3, 4, 5, 6, 7] : (Array.isArray(s?.days) ? s.days : String(s?.days || '').split(',')).map(Number).filter(Boolean));
const keysOf = (s) => (Array.isArray(s?.holidays) ? s.holidays : String(s?.holidays || '').split(',')).filter(Boolean);
const sameMoment = (a, b) => {
  const anchored = (s) => s?.anchor && s.anchor !== 'clock';
  if (anchored(a) || anchored(b)) return anchored(a) && anchored(b) && a.anchor === b.anchor && Number(a.offset_min || 0) === Number(b.offset_min || 0);
  return Boolean(a?.time) && String(a.time).slice(0, 5) === String(b?.time || '').slice(0, 5);
};
// (anchor ids and holiday keys are not translated here — the editor shows the
// named version; this text is the backstop for non-editor clients)
const momentHe = (s) => (s?.anchor && s.anchor !== 'clock' ? 'אותו זמן הלכתי' : String(s?.time || '').slice(0, 5));
const monthDay = (ymd) => { const [, mo, d] = String(ymd).slice(0, 10).split('-').map(Number); return mo * 100 + d; };
// yearly month-day spans on a cyclic year (a range may wrap December → January)
const cyclicOverlap = ([a1, a2], [b1, b2]) => {
  const CYCLE = 1300;
  const norm = ([x, y]) => (y < x ? [x, y + CYCLE] : [x, y]);
  const [x1, y1] = norm([a1, a2]);
  const [x2, y2] = norm([b1, b2]);
  return [-CYCLE, 0, CYCLE].some((k) => x1 <= y2 + k && x2 + k <= y1);
};
export function schedulerCollisions(schedulers) {
  const out = [];
  const list = Array.isArray(schedulers) ? schedulers.filter((s) => s?.repeat_type) : [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if ((a.action === 'off') === (b.action === 'off') || !sameMoment(a, b)) continue;
      let where = null;
      if (a.repeat_type === 'weekly' && b.repeat_type === 'weekly') {
        const hit = daysOf(a).filter((d) => daysOf(b).includes(d)).sort((x, y) => x - y);
        if (hit.length) where = `בימי ${hit.map((d) => DAY_NAMES_HE[d]).join(', ')}`;
      } else if (a.repeat_type === 'holiday' && b.repeat_type === 'holiday') {
        const hit = keysOf(a).filter((k) => keysOf(b).includes(k));
        if (hit.length) where = hit.length === 1 ? 'באותו יום שבת/חג' : `ב-${hit.length} מימי השבת/החג שנבחרו`;
      } else if (['once', 'yearly'].includes(a.repeat_type) && ['once', 'yearly'].includes(b.repeat_type)
        && a.calendar !== 'heb' && b.calendar !== 'heb' && a.date && b.date) {
        // civil ranges only — Hebrew ranges are compared by the editor, which has the converters
        const span = (s) => [String(s.date).slice(0, 10), String(s.end_date || s.date).slice(0, 10)];
        const [a1, a2] = span(a), [b1, b2] = span(b);
        const overlap = a.repeat_type === 'once' && b.repeat_type === 'once'
          ? a1 <= b2 && b1 <= a2
          : cyclicOverlap([monthDay(a1), monthDay(a2)], [monthDay(b1), monthDay(b2)]);
        if (overlap) where = 'באותם תאריכים';
      }
      if (where) out.push(`שני תזמונים מתנגשים: הדלקה וכיבוי ב${momentHe(a)} ${where} — שנו את השעה או את הימים של אחד מהם`);
    }
  }
  return out;
}

// Contradictions the editor refuses too (PlanEditor.jsx planConflicts): an
// exclusion that cancels days a scheduler was explicitly given — weekday
// items vs a weekly scheduler's picked days (a daily one is a carve-out, not
// a conflict), holiday items vs a holiday scheduler's keys — plus two
// schedulers colliding (schedulerCollisions). Date ranges are checked by the
// editor only (Hebrew/civil comparison needs its converters).
// Returns Hebrew messages; empty = fine.
export function planConflicts(schedulers, exclusions) {
  const out = schedulerCollisions(schedulers);
  for (const x of Array.isArray(exclusions) ? exclusions : []) {
    if (!x || x.derived) continue;
    for (const s of Array.isArray(schedulers) ? schedulers : []) {
      if (x.type === 'weekly' && s?.repeat_type === 'weekly' && !s.daily) {
        const xd = (Array.isArray(x.days) ? x.days : String(x.days || '').split(',')).map(Number);
        const hit = (s.days || []).map(Number).filter((d) => xd.includes(d)).sort((a, b) => a - b);
        if (hit.length) out.push(`החרגה בימי ${hit.map((d) => DAY_NAMES_HE[d]).join(', ')} מבטלת תזמון שנקבע לימים אלו`);
      } else if (x.type === 'weekly' && s?.repeat_type === 'once' && s.calendar !== 'heb' && /^\d{4}-\d{2}-\d{2}$/.test(String(s.date || ''))) {
        // a one-time action on an excluded weekday
        const dow = new Date(`${s.date}T12:00:00Z`).getUTCDay() + 1;
        const xd = (Array.isArray(x.days) ? x.days : String(x.days || '').split(',')).map(Number);
        if (xd.includes(dow)) out.push(`החרגה בימי ${DAY_NAMES_HE[dow]} מבטלת תזמון חד-פעמי שנקבע ל-${s.date.slice(8, 10)}.${s.date.slice(5, 7)}`);
      } else if (x.type === 'holiday' && s?.repeat_type === 'holiday') {
        const xk = Array.isArray(x.holidays) ? x.holidays : String(x.holidays || '').split(',');
        const hit = (Array.isArray(s.holidays) ? s.holidays : String(s.holidays || '').split(',')).filter((k) => k && xk.includes(k));
        if (hit.length) out.push(`החרגה של ${hit.join(', ')} מבטלת תזמון שנקבע לימים אלו`);
      }
    }
  }
  return out;
}

// Exclusions a scheduler's rows carry: the user's list, plus — for the all-year
// (weekly) ones — whatever the plan's replace-mode schedulers carve out.
export function exclusionsFor(sch, exclusions, derived) {
  const user = Array.isArray(exclusions) ? exclusions : [];
  const extra = sch?.repeat_type === 'weekly' && derived?.length ? derived : [];
  const all = [...user, ...extra];
  return all.length ? all : (exclusions ?? null);
}

function schedulerRows(sch, exclusions) {
  const side = sch?.action === 'off' ? 'off' : 'on';
  const type = ['weekly', 'once', 'yearly', 'holiday'].includes(sch?.repeat_type) ? sch.repeat_type : 'weekly';
  const base = {
    repeat_type: type, excl_list: exclusions ?? null, plan_mode: schedulerMode({ ...sch, repeat_type: type }),
    on_time: null, on_day_of_week: null, on_date: null, on_anchor: 'clock', on_offset_min: 0,
    off_time: null, off_day_of_week: null, off_date: null, off_anchor: 'clock', off_offset_min: 0,
  };
  const anchor = sch.anchor && sch.anchor !== 'clock' ? String(sch.anchor) : 'clock';
  if (anchor === 'clock') base[`${side}_time`] = sch.time ?? null;
  else {
    base[`${side}_anchor`] = anchor;
    base[`${side}_offset_min`] = Number(sch.offset_min || 0);
  }
  if (type === 'holiday') {
    base.holidays = sch.holidays;
    return [base];
  }
  const heb = sch.calendar === 'heb';
  if (type === 'yearly') {
    base.annual_calendar = heb ? 'heb' : 'greg';
    // A range (end_* given) = the action fires on every day of it, each year
    // (holidays.js resolveYearlySchedule); absent end = the single day.
    if (heb) {
      base.annual_heb_day = sch.heb_day;
      base.annual_heb_month = sch.heb_month;
      base.annual_end_heb_day = sch.end_heb_day || sch.heb_day;
      base.annual_end_heb_month = sch.end_heb_month || sch.heb_month;
    } else {
      base.annual_date = sch.date;
      base.annual_end_date = sch.end_date || sch.date;
    }
    return [base];
  }
  if (type === 'once') {
    if (heb) {
      base.once_heb_day = sch.heb_day;
      base.once_heb_month = sch.heb_month;
    } else {
      base[`${side}_date`] = sch.date;
    }
    return [base];
  }
  if (sch.daily) return [base];
  const days = Array.isArray(sch.days)
    ? [...new Set(sch.days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
    : [];
  if (!days.length) throw errors.validation('בחרו לפחות יום אחד', { days: 'required' });
  return days.map((d) => ({ ...base, [`${side}_day_of_week`]: d }));
}

// Preview for the editor's "הדלקה הבאה …" hint: ONE line per selected day —
// each שבת/חג key (or each weekday) reports its own next concrete event, run
// through the SAME resolvers and calendar expansion as a real save (exclusions
// included). Pure — nothing is written; validation errors (e.g. a past one-time
// date) surface as-is. Returns [{key?, day?, date, time, action}] in firing order.
export async function previewScheduler({ userId, scheduler, exclusions, region, relayId }) {
  // Timezone + region resolve once for all groups (they were two queries per group).
  let tz = 'Asia/Jerusalem';
  if (relayId) {
    const [r] = await query(
      'SELECT d.timezone FROM relays r JOIN devices d ON d.id = r.device_id WHERE r.id = ? AND r.user_id = ?',
      [Number(relayId), userId],
    );
    if (r?.timezone) tz = r.timezone;
  }
  const zr = region || (await query('SELECT zmanim_region FROM users WHERE id = ?', [userId]))[0]?.zmanim_region || DEFAULT_REGION;
  const groups = scheduler?.repeat_type === 'holiday'
    ? parseHolidayKeys(scheduler.holidays).map((key) => ({ key, override: { holidays: [key] } }))
    : scheduler?.repeat_type === 'weekly' && !scheduler.daily && Array.isArray(scheduler.days) && scheduler.days.length
      ? [...new Set(scheduler.days.map(Number))].sort((a, b) => a - b).map((day) => ({ day, override: { days: [day] } }))
      : [{ override: {} }];
  const out = [];
  for (const g of groups) {
    const [next] = await previewOne({ scheduler: { ...scheduler, ...g.override }, exclusions, tz, zr, count: 1 });
    out.push({ ...(g.key ? { key: g.key } : {}), ...(g.day ? { day: g.day } : {}), ...(next || { date: null, time: null, action: scheduler?.action === 'off' ? 'off' : 'on' }) });
  }
  return out.sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    return `${a.date}T${a.time}` < `${b.date}T${b.time}` ? -1 : 1;
  });
}

async function previewOne({ scheduler, exclusions, tz, zr, count = 3 }) {
  const { expandSchedules } = await import('./calendar.js');
  const p = localParts(new Date(), tz);
  const from = { y: p.y, mo: p.mo, d: p.d };
  const nowKey = `${from.y}-${String(from.mo).padStart(2, '0')}-${String(from.d).padStart(2, '0')}T${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
  const rows = [];
  for (const fields of schedulerRows(scheduler, exclusions)) {
    normalizeExclusionFields(fields, { tz });
    normalizeExclusionList(fields, { tz });
    resolveSchedule(fields, { region: zr, tz });
    const s = validateScheduleRules(fields, { tz });
    rows.push({ ...s, id: rows.length + 1, relay_id: 0, relay_name: '', device_id: 0, device_name: '', timezone: tz, zmanim_region: zr });
  }
  return expandSchedules(rows, { from, days: 400 })
    .filter((e) => `${e.date}T${e.time}` > nowKey)
    .slice(0, count)
    .map((e) => ({ date: e.date, time: e.time, action: e.action }));
}

// A plan_id is client-minted, so it must never be shared across accounts: rows
// carrying another user's token would show up under their plan in admin views.
// Same 404 as any foreign object — no hint that the token exists.
async function assertPlanIdFree(conn, planId, userId) {
  if (!planId) return;
  const [rows] = await conn.query(
    'SELECT 1 FROM schedules WHERE plan_id = ? AND user_id <> ? LIMIT 1',
    [planId, userId],
  );
  if (rows.length) throw errors.notFound();
}

// תוכנית save — ONE transaction: the plan's existing member rows are soft-deleted
// [D37] and every (channel × scheduler × weekly day) combination is inserted
// fresh, all sharing plan_id, the plan name and its exclusion list. The devices
// touched (old and new) get one version bump + push each.
export async function savePlan({ userId, planId, name, relayIds, schedulers, exclusions, createdVia = 'web', actor = null }) {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(planId || ''))) throw errors.validation('plan_id required', { plan_id: '1-32 chars' });
  const relays = [...new Set((Array.isArray(relayIds) ? relayIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!relays.length) throw errors.validation('בחרו לפחות ערוץ אחד', { relay_ids: 'required' });
  if (!Array.isArray(schedulers) || !schedulers.length) throw errors.validation('הוסיפו לפחות תזמון אחד לתוכנית', { schedulers: 'required' });
  if (schedulers.length > 40) throw errors.validation('עד 40 תזמונים בתוכנית', { schedulers: 'max 40' });
  const conflicts = planConflicts(schedulers, exclusions);
  if (conflicts.length) throw errors.validation(conflicts[0], { exclusions: 'conflict', conflicts });
  const deviceIds = new Set();
  const ids = [];
  await withTransaction(async (conn) => {
    await assertPlanIdFree(conn, planId, userId);
    const [existing] = await conn.query(
      `SELECT s.id, s.name, r.device_id FROM schedules s JOIN relays r ON r.id = s.relay_id
       WHERE s.plan_id = ? AND s.user_id = ? AND s.deleted_at IS NULL FOR UPDATE`,
      [planId, userId],
    );
    let planName = String(name ?? '').trim().slice(0, 100) || existing[0]?.name || '';
    if (!planName) {
      const [cntRows] = await conn.query(
        'SELECT COUNT(DISTINCT plan_id) AS n FROM schedules WHERE user_id = ? AND plan_id IS NOT NULL AND plan_id <> ? AND deleted_at IS NULL',
        [userId, planId],
      );
      planName = `תוכנית ${Number(cntRows[0].n) + 1}`;
    }
    if (existing.length) {
      await conn.query(
        `UPDATE schedules SET deleted_at = UTC_TIMESTAMP(), is_enabled = FALSE, updated_by = COALESCE(?, updated_by)
         WHERE id IN (${existing.map(() => '?').join(',')})`,
        [actor, ...existing.map((e) => e.id)],
      );
      for (const e of existing) deviceIds.add(Number(e.device_id));
    }
    const derived = derivedExclusions(schedulers);
    for (const relayId of relays) {
      const relay = await requireRelay(conn, relayId, userId);
      deviceIds.add(Number(relay.device_id));
      for (const sch of schedulers) {
        for (const fields of schedulerRows(sch, exclusionsFor(sch, exclusions, derived))) {
          ids.push(await insertScheduleRow(conn, { relay, name: planName, planId, fields, createdVia, actor }));
        }
      }
    }
    await bumpDevices(conn, [...deviceIds]);
  });
  await pushAfterCommit([...deviceIds]);
  return { plan_id: planId, ids };
}

// Enable/disable every member row of a plan in one transaction. Returns what
// the action log needs: the plan's name, member count, and the enabled state
// before/after (before = "any member was enabled").
export async function setPlanEnabled({ userId, planId, isEnabled, actor = null }) {
  const deviceIds = new Set();
  let info;
  await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT s.id, s.name, s.is_enabled, s.relay_id, r.device_id FROM schedules s JOIN relays r ON r.id = s.relay_id
       WHERE s.plan_id = ? AND s.user_id = ? AND s.deleted_at IS NULL FOR UPDATE`,
      [String(planId), userId],
    );
    if (!rows.length) throw errors.notFound('NOT_FOUND', 'Plan not found');
    await conn.query(
      `UPDATE schedules SET is_enabled = ?, updated_by = COALESCE(?, updated_by) WHERE id IN (${rows.map(() => '?').join(',')})`,
      [isEnabled ? 1 : 0, actor, ...rows.map((r) => r.id)],
    );
    for (const r of rows) deviceIds.add(Number(r.device_id));
    await bumpDevices(conn, [...deviceIds]);
    info = {
      plan_id: String(planId), name: rows[0].name, members: rows.length, first_id: rows[0].id,
      relay_ids: [...new Set(rows.map((r) => Number(r.relay_id)))],
      before: { is_enabled: rows.some((r) => r.is_enabled) }, after: { is_enabled: Boolean(isEnabled) },
    };
  });
  await pushAfterCommit([...deviceIds]);
  return info;
}

// Soft-delete every member row of a plan in one transaction (never a physical
// DELETE [D37]); one device bump/push. Returns the plan's name and member count
// for the single action-log entry.
export async function deletePlan({ userId, planId, actor = null }) {
  const deviceIds = new Set();
  let info;
  await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT s.id, s.name, s.relay_id, r.device_id FROM schedules s JOIN relays r ON r.id = s.relay_id
       WHERE s.plan_id = ? AND s.user_id = ? AND s.deleted_at IS NULL FOR UPDATE`,
      [String(planId), userId],
    );
    if (!rows.length) throw errors.notFound('NOT_FOUND', 'Plan not found');
    await conn.query(
      `UPDATE schedules SET deleted_at = UTC_TIMESTAMP(), is_enabled = FALSE, updated_by = COALESCE(?, updated_by)
       WHERE id IN (${rows.map(() => '?').join(',')})`,
      [actor, ...rows.map((r) => r.id)],
    );
    for (const r of rows) deviceIds.add(Number(r.device_id));
    await bumpDevices(conn, [...deviceIds]);
    info = { plan_id: String(planId), name: rows[0].name, members: rows.length, first_id: rows[0].id, member_ids: rows.map((r) => r.id), relay_ids: [...new Set(rows.map((r) => Number(r.relay_id)))] };
  });
  await pushAfterCommit([...deviceIds]);
  return info;
}

// Live member ids of a plan (for the previous-body lookup below).
export async function planMemberIds(userId, planId) {
  const rows = await query(
    'SELECT id FROM schedules WHERE plan_id = ? AND user_id = ? AND deleted_at IS NULL ORDER BY id',
    [String(planId), userId],
  );
  return rows.map((r) => r.id);
}

// The previous saved body of a plan, as the action log recorded it — so a plan
// update can be logged as before → after without reconstructing the editor
// shape from rows. Every plan create/update entry is keyed on the plan's FIRST
// member id of that save, i.e. one of the current member ids — so the lookup
// hits idx_entity instead of parsing JSON across the whole log. Null for a
// plan saved before plan bodies were logged.
export async function lastLoggedPlanBody(planId, memberIds = []) {
  if (!memberIds.length) return null;
  const rows = await query(
    `SELECT diff FROM audit_log WHERE entity = 'schedule' AND action IN ('create','update')
      AND entity_id IN (${memberIds.map(() => '?').join(',')})
      AND JSON_UNQUOTE(JSON_EXTRACT(diff, '$.plan_id')) = ? ORDER BY id DESC LIMIT 1`,
    [...memberIds, String(planId)],
  ).catch(() => []);
  if (!rows.length) return null;
  try {
    const d = typeof rows[0].diff === 'string' ? JSON.parse(rows[0].diff) : rows[0].diff;
    return d?.after && typeof d.after === 'object' ? d.after : null;
  } catch { return null; }
}

// Returns { before, after } limited to the fields the patch touched, so the
// action log can show "פעיל: כן → לא" rather than the new value alone.
export async function updateSchedule({ userId, scheduleId, patch, actor = null }) {
  const deviceIds = [];
  const changed = { before: {}, after: {} };
  await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT s.*, r.device_id, d.timezone FROM schedules s
       JOIN relays r ON r.id = s.relay_id JOIN devices d ON d.id = r.device_id
       WHERE s.id = ? ${userId != null ? 'AND s.user_id = ?' : ''} AND s.deleted_at IS NULL FOR UPDATE`,
      userId != null ? [scheduleId, userId] : [scheduleId],
    );
    const existing = rows[0];
    if (!existing) throw errors.notFound('NOT_FOUND', 'Schedule not found');

    const merged = {
      on_day_of_week: patch.on_day_of_week !== undefined ? patch.on_day_of_week : existing.on_day_of_week,
      on_time: patch.on_time !== undefined ? patch.on_time : (existing.on_time != null ? String(existing.on_time) : null),
      on_anchor: patch.on_anchor !== undefined ? patch.on_anchor : existing.on_anchor,
      on_offset_min: patch.on_offset_min !== undefined ? patch.on_offset_min : existing.on_offset_min,
      off_day_of_week: patch.off_day_of_week !== undefined ? patch.off_day_of_week : existing.off_day_of_week,
      off_time: patch.off_time !== undefined ? patch.off_time : (existing.off_time != null ? String(existing.off_time) : null),
      off_anchor: patch.off_anchor !== undefined ? patch.off_anchor : existing.off_anchor,
      off_offset_min: patch.off_offset_min !== undefined ? patch.off_offset_min : existing.off_offset_min,
      repeat_type: patch.repeat_type !== undefined ? patch.repeat_type : existing.repeat_type,
      holidays: patch.holidays !== undefined ? patch.holidays : existing.holidays,
      annual_date: patch.annual_date !== undefined ? patch.annual_date : (existing.annual_date ? ymdOf(existing.annual_date) : null),
      annual_end_date: patch.annual_end_date !== undefined ? patch.annual_end_date : (existing.annual_end_date ? ymdOf(existing.annual_end_date) : null),
      annual_calendar: patch.annual_calendar !== undefined ? patch.annual_calendar : existing.annual_calendar,
      annual_heb_day: patch.annual_heb_day, annual_heb_month: patch.annual_heb_month,
      annual_end_heb_day: patch.annual_end_heb_day, annual_end_heb_month: patch.annual_end_heb_month,
      once_heb_day: patch.once_heb_day, once_heb_month: patch.once_heb_month,
      on_date: patch.on_date !== undefined ? patch.on_date : (existing.on_date ? ymdOf(existing.on_date) : null),
      off_date: patch.off_date !== undefined ? patch.off_date : (existing.off_date ? ymdOf(existing.off_date) : null),
      excl_type: patch.excl_type !== undefined ? patch.excl_type : existing.excl_type,
      excl_calendar: patch.excl_calendar !== undefined ? patch.excl_calendar : existing.excl_calendar,
      excl_date: patch.excl_date !== undefined ? patch.excl_date : (existing.excl_date ? ymdOf(existing.excl_date) : null),
      excl_end_date: patch.excl_end_date !== undefined ? patch.excl_end_date : (existing.excl_end_date ? ymdOf(existing.excl_end_date) : null),
      excl_holidays: patch.excl_holidays !== undefined ? patch.excl_holidays : existing.excl_holidays,
      excl_days: patch.excl_days !== undefined ? patch.excl_days : existing.excl_days,
      excl_heb_day: patch.excl_heb_day, excl_heb_month: patch.excl_heb_month,
      excl_end_heb_day: patch.excl_end_heb_day, excl_end_heb_month: patch.excl_end_heb_month,
      excl_list: patch.excl_list !== undefined ? patch.excl_list : existing.excl_list,
    };
    const onlyToggle = Object.keys(patch).every((k) => k === 'is_enabled');
    if (!onlyToggle) {
      normalizeExclusionFields(merged, { tz: existing.timezone });
      normalizeExclusionList(merged, { tz: existing.timezone });
      resolveSchedule(merged, { region: await regionOf(conn, existing.user_id), tz: existing.timezone });
    }
    const s = onlyToggle ? merged : validateScheduleRules(merged, { tz: existing.timezone });
    const is_enabled = patch.is_enabled !== undefined ? (patch.is_enabled ? 1 : 0) : existing.is_enabled;
    // What the log shows as before → after: only the schedule's own editable
    // columns (not device_id/timezone from the join), and only when the value
    // really changes — an empty name means "keep" (COALESCE below), not a rename.
    const LOGGED = new Set(['name', 'on_day_of_week', 'on_time', 'on_anchor', 'on_offset_min', 'off_day_of_week', 'off_time', 'off_anchor', 'off_offset_min',
      'repeat_type', 'holidays', 'annual_date', 'annual_end_date', 'annual_calendar', 'on_date', 'off_date',
      'excl_type', 'excl_date', 'excl_end_date', 'excl_calendar', 'excl_holidays', 'excl_days', 'excl_list']);
    const hhmm = (t) => (t == null ? null : String(t).slice(0, 5));
    const norm = (k, v) => (v instanceof Date ? ymdOf(v) : (k === 'on_time' || k === 'off_time') ? hhmm(v) : v);
    for (const k of Object.keys(patch)) {
      if (k === 'is_enabled') {
        const b = Boolean(Number(existing.is_enabled)), a = Boolean(is_enabled);
        if (b !== a) { changed.before.is_enabled = b; changed.after.is_enabled = a; }
        continue;
      }
      if (!LOGGED.has(k)) continue;
      if (k === 'name' && !String(patch.name ?? '').trim()) continue;
      const b = norm(k, existing[k]), a = norm(k, patch[k]);
      if (JSON.stringify(b ?? null) === JSON.stringify(a ?? null)) continue;
      changed.before[k] = b ?? null;
      changed.after[k] = a ?? null;
    }

    // Rename: a non-empty patch.name replaces the stored name; empty/absent keeps it.
    const newName = patch.name !== undefined ? String(patch.name ?? '').trim().slice(0, 100) : '';
    await conn.query(
      `UPDATE schedules SET name = COALESCE(?, name), on_day_of_week=?, on_time=?, on_anchor=?, on_offset_min=?,
        off_day_of_week=?, off_time=?, off_anchor=?, off_offset_min=?,
        repeat_type=?, holidays=?, annual_date=?, annual_end_date=?, annual_calendar=?, excl_type=?, excl_date=?, excl_end_date=?, excl_calendar=?, excl_holidays=?, excl_days=?, excl_list=?, on_date=?, off_date=?, is_enabled=?, updated_by = COALESCE(?, updated_by)
       WHERE id = ?`,
      [newName || null, s.on_day_of_week, s.on_time, s.on_anchor ?? 'clock', s.on_offset_min ?? 0,
        s.off_day_of_week, s.off_time, s.off_anchor ?? 'clock', s.off_offset_min ?? 0,
        s.repeat_type, s.repeat_type === 'holiday' ? (s.holidays ?? null) : null,
        s.repeat_type === 'yearly' ? (s.annual_date ?? null) : null,
        s.repeat_type === 'yearly' ? (s.annual_end_date ?? null) : null,
        s.repeat_type === 'yearly' ? (s.annual_calendar ?? null) : null,
        s.excl_type ?? null, s.excl_date ?? null, s.excl_end_date ?? null, s.excl_calendar ?? null,
        s.excl_holidays ?? null, s.excl_days ?? null, s.excl_list ?? null,
        s.on_date ?? null, s.off_date ?? null, is_enabled, actor, scheduleId],
    );
    deviceIds.push(existing.device_id);
    await bumpDevices(conn, deviceIds);
  });
  await pushAfterCommit(deviceIds);
  return changed;
}

// [D37] Soft delete — physical DELETE is never issued against schedules, by any actor.
export async function deleteSchedule({ userId, scheduleId, actor = null }) {
  const deviceIds = [];
  await withTransaction(async (conn) => {
    const [rows] = await conn.query(
      `SELECT s.id, r.device_id FROM schedules s JOIN relays r ON r.id = s.relay_id
       WHERE s.id = ? ${userId != null ? 'AND s.user_id = ?' : ''} AND s.deleted_at IS NULL FOR UPDATE`,
      userId != null ? [scheduleId, userId] : [scheduleId],
    );
    if (!rows[0]) throw errors.notFound('NOT_FOUND', 'Schedule not found');
    await conn.query(
      'UPDATE schedules SET deleted_at = UTC_TIMESTAMP(), is_enabled = FALSE, updated_by = COALESCE(?, updated_by) WHERE id = ?',
      [actor, scheduleId],
    );
    deviceIds.push(rows[0].device_id);
    await bumpDevices(conn, deviceIds);
  });
  await pushAfterCommit(deviceIds);
}

export async function listSchedules({ userId }) {
  const rows = await query(
    `SELECT s.id, s.name, s.plan_id, s.plan_mode, s.relay_id, r.name AS relay_name, d.id AS device_id, d.name AS device_name, d.sync_status,
            s.user_id, u.full_name AS user_name,
            s.on_day_of_week, TIME_FORMAT(s.on_time,'%H:%i') AS on_time, s.on_anchor, s.on_offset_min,
            s.off_day_of_week, TIME_FORMAT(s.off_time,'%H:%i') AS off_time, s.off_anchor, s.off_offset_min,
            s.repeat_type, s.holidays, s.annual_date, s.annual_end_date, s.annual_calendar,
            s.excl_type, s.excl_date, s.excl_end_date, s.excl_calendar, s.excl_holidays, s.excl_days, s.excl_list,
            s.on_date, s.off_date, s.is_enabled, s.created_via, s.created_at
     FROM schedules s
     JOIN relays r ON r.id = s.relay_id
     JOIN devices d ON d.id = r.device_id
     LEFT JOIN users u ON u.id = s.user_id
     WHERE s.deleted_at IS NULL ${userId != null ? 'AND s.user_id = ?' : ''}
     ORDER BY s.id DESC`,
    userId != null ? [userId] : [],
  );
  // Hebrew-anniversary rows also expose their Hebrew day/month (both range
  // ends; a missing end mirrors the start) for the UI — same for a Hebrew
  // per-schedule החרגה range.
  for (const r of rows) {
    if (r.repeat_type === 'yearly' && r.annual_calendar === 'heb' && r.annual_date) {
      const hd = new HDate(new Date(`${ymdOf(r.annual_date)}T12:00:00`));
      r.annual_heb_day = hd.getDate();
      r.annual_heb_month = hd.getMonth();
      const he = new HDate(new Date(`${ymdOf(r.annual_end_date || r.annual_date)}T12:00:00`));
      r.annual_end_heb_day = he.getDate();
      r.annual_end_heb_month = he.getMonth();
    }
    if (r.excl_calendar === 'heb' && r.excl_date) {
      const hd = new HDate(new Date(`${ymdOf(r.excl_date)}T12:00:00`));
      r.excl_heb_day = hd.getDate();
      r.excl_heb_month = hd.getMonth();
      const he = new HDate(new Date(`${ymdOf(r.excl_end_date || r.excl_date)}T12:00:00`));
      r.excl_end_heb_day = he.getDate();
      r.excl_end_heb_month = he.getMonth();
    }
    // תוכנית exclusion list: parsed, Hebrew ranges carrying their day/month picks.
    r.excl_list = parseExclList(r.excl_list).map((x) => {
      if (x.calendar !== 'heb' || !x.date) return x;
      const hd = new HDate(new Date(`${ymdOf(x.date)}T12:00:00`));
      const he = new HDate(new Date(`${ymdOf(x.end_date || x.date)}T12:00:00`));
      return { ...x, heb_day: hd.getDate(), heb_month: hd.getMonth(), end_heb_day: he.getDate(), end_heb_month: he.getMonth() };
    });
  }
  return rows;
}

// One-line Hebrew description of a listSchedules row, phrased for readout over the
// phone — used by the IVR schedules menu and the voice-command interpreter prompt.
// No '.' in the output: Yemot treats a dot inside TTS text as an item separator.
export function describeScheduleHe(row) {
  const hhmm = (t) => String(t).slice(0, 5);
  const dayMonth = (d) => {
    const p = ymdOf(d).split('-');
    return `${Number(p[2])} לחודש ${Number(p[1])}`;
  };
  const side = (label, day, time, date, anchor) => {
    if (!time) return null;
    let when = '';
    const yearlyRange = row.repeat_type === 'yearly' && row.annual_date && row.annual_end_date
      && ymdOf(row.annual_end_date) !== ymdOf(row.annual_date) && !(row.on_time && row.off_time);
    if (yearlyRange) {
      // one-sided range: fires every day from→to (holidays.js)
      when = ` כל יום מ${dayMonth(row.annual_date)} עד ${dayMonth(row.annual_end_date)}`;
    } else if ((row.repeat_type === 'once' || row.repeat_type === 'yearly' || row.repeat_type === 'holiday') && date) {
      when = ` בתאריך ${dayMonth(date)}`;
    } else if (day != null) {
      when = ` ביום ${DAY_NAMES_HE[day]}`;
    }
    const zman = anchor && anchor !== 'clock' ? ', לפי זמן הלכתי' : '';
    return `${label}${when} בשעה ${hhmm(time)}${zman}`;
  };
  // Yemot-safe Hebrew date readout for the per-schedule החרגה clause.
  const HEB_MONTH_HE = {
    1: 'ניסן', 2: 'אייר', 3: 'סיון', 4: 'תמוז', 5: 'אב', 6: 'אלול', 7: 'תשרי',
    8: 'חשון', 9: 'כסלו', 10: 'טבת', 11: 'שבט', 12: 'אדר', 13: 'אדר ב',
  };
  const exclDM = (d) => {
    if (row.excl_calendar === 'heb') {
      const hd = new HDate(new Date(`${ymdOf(d)}T12:00:00`));
      return `${hd.getDate()} ${HEB_MONTH_HE[hd.getMonth()] || ''}`;
    }
    return dayMonth(d);
  };
  let excl = '';
  if (row.excl_type === 'weekly') {
    const days = String(row.excl_days || '').split(',').filter(Boolean).map((d) => DAY_NAMES_HE[d]).join(' ו');
    if (days) excl = `, עם החרגה בימי ${days}`;
  } else if (row.excl_type === 'holiday') {
    const keys = String(row.excl_holidays || '').split(',').filter(Boolean);
    const parts = [];
    if (keys.includes('shabbat')) parts.push('בשבתות');
    if (keys.some((k) => k !== 'shabbat')) parts.push('בחגים');
    if (parts.length) excl = `, עם החרגה ${parts.join(' ו')}`;
  } else if (row.excl_date) {
    excl = `, עם החרגה מ${exclDM(row.excl_date)} עד ${exclDM(row.excl_end_date || row.excl_date)}`;
  } else if (Array.isArray(row.excl_list) && row.excl_list.length) {
    // תוכנית list: read the first user item out, count the rest (derived
    // items — carved out by replace-mode schedulers — are read as such).
    const user = row.excl_list.filter((x) => !x?.derived);
    const derived = row.excl_list.length - user.length;
    const x = user[0];
    const dm = (d) => (x?.calendar === 'heb'
      ? (() => { const hd = new HDate(new Date(`${ymdOf(d)}T12:00:00`)); return `${hd.getDate()} ${HEB_MONTH_HE[hd.getMonth()] || ''}`; })()
      : dayMonth(d));
    let first = '';
    if (x?.type === 'weekly') {
      const days = (x.days || []).map((d) => DAY_NAMES_HE[d]).filter(Boolean).join(' ו');
      if (days) first = `בימי ${days}`;
    } else if (x?.type === 'holiday') {
      const keys = x.holidays || [];
      const parts = [];
      if (keys.includes('shabbat')) parts.push('בשבתות');
      if (keys.some((k) => k !== 'shabbat')) parts.push('בחגים');
      first = parts.join(' ו');
    } else if (x?.date) {
      first = `מ${dm(x.date)} עד ${dm(x.end_date || x.date)}`;
    }
    if (first) excl = `, עם החרגה ${first}${user.length > 1 ? ` ועוד ${user.length - 1}` : ''}`;
    if (derived) excl += `, ולא פועל בימי ${derived === 1 ? 'התזמון המיוחד' : 'התזמונים המיוחדים'} של התוכנית`;
  }
  // every dated scheduler of a תוכנית replaces the weekly ones on its days (schedulerMode)
  const modeNote = row.plan_id && row.repeat_type !== 'weekly' ? ', במקום התזמון הקבוע' : '';
  const type = row.repeat_type === 'once' ? 'חד פעמי'
    : row.repeat_type === 'yearly' ? 'שנתי'
    : row.repeat_type === 'holiday' ? 'לחגים'
    : (row.on_day_of_week == null && row.off_day_of_week == null) ? 'יומי' : 'שבועי';
  const sides = [
    side('הדלקה', row.on_day_of_week, row.on_time, row.on_date, row.on_anchor),
    side('כיבוי', row.off_day_of_week, row.off_time, row.off_date, row.off_anchor),
  ].filter(Boolean).join(', ');
  const disabled = row.is_enabled ? '' : ' (מושבת)';
  // Comma, not colon, after the name — Yemot rejects reads with non-time colons.
  // A custom name leads the readout so the caller recognizes their own labels.
  const label = row.name && !/^תזמון \d+$/.test(row.name) ? `${row.name}, ` : '';
  return `${label}תזמון ${type} לממסר ${row.relay_name}, ${sides}${modeNote}${excl}${disabled}`;
}

function ymdOf(v) {
  if (v instanceof Date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  }
  return String(v).slice(0, 10);
}

// Used by the scheduler and firmware-boot logic mirrors: expand a schedule row into
// its two (day,time,action) events. Weekly only; once handled by dates.
export function scheduleEvents(row) {
  return [
    { day: row.on_day_of_week ?? 0, time: String(row.on_time), action: 'on' },
    { day: row.off_day_of_week ?? 0, time: String(row.off_time), action: 'off' },
  ];
}

export { wallToUtc };

// ── plans, read out over the phone ────────────────────────────────────────────
// The IVR schedules menu reads a תוכנית the way the site shows it: its name, its
// channels, and its on/off times grouped by the days they run on —
// "יום חול, לערוץ בית שני, בימים ראשון עד שישי, הדלקה בשעה 05:00, כיבוי בשעה 09:30, …"
// — instead of one database row at a time (a plan is many rows: one per day and
// channel). Rows without a plan are read one by one, as before. Pure.
// No '.' in the output: Yemot treats a dot inside read text as an item separator.

// [1..6] → "בימים ראשון עד שישי" · [1,3] → "בימי ראשון ושלישי" · all seven / none → "כל יום"
export function daysHe(days) {
  const d = [...new Set((days || []).map(Number).filter((n) => n >= 1 && n <= 7))].sort((a, b) => a - b);
  if (!d.length || d.length === 7) return 'כל יום';
  if (d.length === 1) return `ביום ${DAY_NAMES_HE[d[0]]}`;
  const run = d.every((n, i) => i === 0 || n === d[i - 1] + 1);
  if (run && d.length >= 3) return `בימים ${DAY_NAMES_HE[d[0]]} עד ${DAY_NAMES_HE[d[d.length - 1]]}`;
  const names = d.map((n) => DAY_NAMES_HE[n]);
  return `בימי ${names.slice(0, -1).join(', ')} ו${names[names.length - 1]}`;
}

// Halachic times and שבת/חג days as they are SAID (no brackets, no gershayim).
const ANCHOR_SPOKEN = {
  alot_early: 'עלות השחר לדעה המוקדמת', alot: 'עלות השחר', misheyakir: 'זמן ציצית ותפילין', sunrise: 'הזריחה',
  sof_shma_mga: 'סוף זמן קריאת שמע של המגן אברהם', sof_shma: 'סוף זמן קריאת שמע', sof_tfila: 'סוף זמן תפילה',
  chatzot: 'חצות היום', mincha_gedola: 'מנחה גדולה', mincha_ketana: 'מנחה קטנה', plag_mincha: 'פלג המנחה',
  candles: 'כניסת השבת', sunset: 'השקיעה', tzeit: 'צאת הכוכבים', tzeit_rt: 'צאת הכוכבים של רבנו תם',
  shabbat_end: 'צאת השבת', shabbat_end_rt: 'צאת השבת של רבנו תם', chatzot_layla: 'חצות הלילה',
};
const HOLIDAY_SPOKEN = {
  shabbat: 'שבת', rosh_hashana: 'ראש השנה', rosh_hashana_1: 'יום ראשון של ראש השנה', rosh_hashana_2: 'יום שני של ראש השנה',
  yom_kippur: 'יום כיפור', sukkot: 'חג ראשון של סוכות', shemini_atzeret: 'שמיני עצרת', pesach_1: 'חג ראשון של פסח',
  pesach_7: 'שביעי של פסח', shavuot: 'שבועות',
  motzaei_shabbat: 'מוצאי שבת', motzaei_rosh_hashana: 'מוצאי ראש השנה', motzaei_yom_kippur: 'מוצאי יום כיפור',
  motzaei_sukkot: 'מוצאי חג ראשון של סוכות', motzaei_shemini_atzeret: 'מוצאי שמיני עצרת', motzaei_pesach_1: 'מוצאי חג ראשון של פסח',
  motzaei_pesach_7: 'מוצאי שביעי של פסח', motzaei_shavuot: 'מוצאי שבועות',
};
const HOLIDAY_DAY_KEYS = ['shabbat', 'rosh_hashana_1', 'rosh_hashana_2', 'yom_kippur', 'sukkot', 'shemini_atzeret', 'pesach_1', 'pesach_7', 'shavuot'];
// "shabbat" → "בשבת" · every day key → "בכל השבתות והחגים" · else the names, in the picker's order
export function holidaysHe(csv) {
  const keys = (Array.isArray(csv) ? csv : String(csv || '').split(',')).filter(Boolean)
    .flatMap((k) => (k === 'rosh_hashana' ? ['rosh_hashana_1', 'rosh_hashana_2'] : [k]));
  const days = HOLIDAY_DAY_KEYS.filter((k) => keys.includes(k));
  const rest = keys.filter((k) => !HOLIDAY_DAY_KEYS.includes(k));
  const names = [...(days.length === HOLIDAY_DAY_KEYS.length ? ['כל השבתות והחגים'] : days.map((k) => HOLIDAY_SPOKEN[k] || k)), ...rest.map((k) => HOLIDAY_SPOKEN[k] || k)];
  if (!names.length) return 'בשבתות ובחגים';
  return `ב${names.length > 1 ? `${names.slice(0, -1).join(', ')} וב${names[names.length - 1]}` : names[0]}`;
}
// The moment of one side of a row, as said: "בשעה 12:50" · "35 דקות לפני הזריחה" · "בצאת השבת"
function spokenMoment(time, anchor, offsetMin) {
  if (!anchor || anchor === 'clock') return `בשעה ${String(time).slice(0, 5)}`;
  const name = ANCHOR_SPOKEN[anchor] || 'הזמן ההלכתי';
  const off = Number(offsetMin) || 0;
  if (!off) return `ב${name}`;
  const n = Math.abs(off);
  return `${n === 1 ? 'דקה' : `${n} דקות`} ${off < 0 ? 'לפני' : 'אחרי'} ${name}`;
}

// listSchedules rows → the items the phone menu walks through, oldest first:
// [{ plan_id | null, ids: [schedule ids], name, enabled, desc }]
export function describePlansHe(rows) {
  const groups = new Map();
  for (const r of rows || []) {
    const key = r.plan_id ? `p:${r.plan_id}` : `s:${r.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const hhmm = (t) => String(t).slice(0, 5);
  const items = [];
  for (const members of groups.values()) {
    const first = members[0];
    const ids = members.map((m) => m.id);
    const enabled = members.some((m) => m.is_enabled);
    if (!first.plan_id) {
      items.push({ plan_id: null, ids, name: first.name || null, enabled, desc: describeScheduleHe(first) });
      continue;
    }
    const channels = [...new Map(members.map((m) => [m.relay_id, m.relay_name])).values()];
    // Every channel of a plan carries the same schedulers — read one channel's.
    const mine = members.filter((m) => m.relay_id === first.relay_id);
    // Weekly actions fold across their days: same action at the same moment → one line.
    const weekly = new Map();
    const other = [];
    // שבת/חג actions: read by the days they belong to and their own moment ("35 דקות
    // לפני הזריחה"), never by the next calendar date the row happens to be resolved to.
    const holiday = new Map();
    for (const m of mine) {
      if (m.repeat_type === 'holiday') {
        for (const [action, label] of [['on', 'הדלקה'], ['off', 'כיבוי']]) {
          const time = m[`${action}_time`];
          if (!time) continue;
          const when = holidaysHe(m.holidays);
          const moment = spokenMoment(time, m[`${action}_anchor`], m[`${action}_offset_min`]);
          const k = `${when}|${action}|${moment}`;
          // order within the day: the resolved date (Friday night before Saturday morning), then the clock
          const date = m[`${action}_date`];
          if (!holiday.has(k)) holiday.set(k, { when, text: `${label} ${moment}`, order: `${date ? ymdOf(date) : '9999-99-99'} ${hhmm(time)}` });
        }
        continue;
      }
      if (m.repeat_type !== 'weekly') { const d = describeDatedHe(m); if (d && !other.includes(d)) other.push(d); continue; }
      for (const [action, label] of [['on', 'הדלקה'], ['off', 'כיבוי']]) {
        const time = m[`${action}_time`];
        if (!time) continue;
        const anchor = m[`${action}_anchor`];
        const zman = anchor && anchor !== 'clock';
        const k = `${action}|${zman ? `${anchor}|${m[`${action}_offset_min`] ?? 0}` : hhmm(time)}`;
        if (!weekly.has(k)) weekly.set(k, { label, time: hhmm(time), zman, days: [], daily: false });
        const day = m[`${action}_day_of_week`];
        if (day == null) weekly.get(k).daily = true; else weekly.get(k).days.push(Number(day));
      }
    }
    // …then lines that run on the same days are read under one "בימים …" heading, in time order.
    const byDays = new Map();
    for (const a of [...weekly.values()].sort((x, y) => x.time.localeCompare(y.time))) {
      const when = a.daily ? 'כל יום' : daysHe(a.days);
      if (!byDays.has(when)) byDays.set(when, { first: a.daily ? 0 : Math.min(...a.days), acts: [] });
      byDays.get(when).acts.push(`${a.label} בשעה ${a.time}${a.zman ? ' לפי זמן הלכתי' : ''}`);
    }
    const lines = [...byDays.entries()].sort((x, y) => x[1].first - y[1].first).map(([when, g]) => `${when}, ${g.acts.join(', ')}`);
    const byHoliday = new Map();
    for (const a of [...holiday.values()].sort((x, y) => x.order.localeCompare(y.order))) {
      if (!byHoliday.has(a.when)) byHoliday.set(a.when, []);
      byHoliday.get(a.when).push(a.text);
    }
    for (const [when, acts] of byHoliday) lines.push(`${when}, ${acts.join(', ')}`);
    const name = first.name && !/^תזמון \d+$/.test(first.name) ? first.name : 'ללא שם';
    const chan = channels.length === 1 ? `לערוץ ${channels[0]}` : `לערוצים ${channels.slice(0, -1).join(', ')} ו${channels[channels.length - 1]}`;
    const desc = [`תוכנית ${name}`, chan, ...lines, ...other].join(', ') + (enabled ? '' : ', התוכנית כבויה');
    items.push({ plan_id: String(first.plan_id), ids, name, enabled, desc });
  }
  return items.sort((a, b) => Math.min(...a.ids) - Math.min(...b.ids));
}

// A dated plan row (חג / שנתי / חד פעמי) as one spoken clause: the row's own readout
// without the "תזמון … לממסר …" opening, which the plan heading already said.
function describeDatedHe(row) {
  const full = describeScheduleHe({ ...row, name: null, is_enabled: true });
  const cut = full.indexOf(', ');
  const type = row.repeat_type === 'once' ? 'חד פעמי' : row.repeat_type === 'yearly' ? 'שנתי' : 'לחגים';
  return cut >= 0 ? `${type}, ${full.slice(cut + 2)}` : full;
}
