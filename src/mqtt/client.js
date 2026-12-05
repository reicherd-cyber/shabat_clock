// MQTT contract per SPEC §5. Server connects via localhost 1883 with its superuser
// cred [D13]; devices use 8883 TLS with per-device creds + ACL.
import crypto from 'node:crypto';
import mqtt from 'mqtt';
import { env } from '../config/env.js';
import { isPrimary } from '../config/role.js';
import { assertDeviceCommand } from '../config/sandbox.js';
import { replyIsFrom, replyTopicUid, replySrcFor } from './reply-src.js';
import { query } from '../db/pool.js';
import { buildWirePayload } from '../services/schedulePayload.js';
import { ingestExecReport, reconcileDevice } from '../services/executions.js';
import { SCHEDULE_ACK_TIMEOUT_MS } from '../config/constants.js';

let client = null;
const ackWaiters = new Map();      // cmd_id → resolve
const scheduleAckTimers = new Map(); // device_id → timeout
const lastExecDropped = new Map(); // device_id → last seen exec_dropped counter
const shellyRpcWaiters = new Map(); // rpc id → {prefix, uid, resolve}
// Every server on the broker (production, staging, a local dev) hears every
// reply (all subscribe the same reply topics). Ids used to count from 1 in
// every process, so two servers could hold the same id at once and a probe of
// device A could resolve with device B's status. Start each process at a random
// point in the id space, and (below) match a reply on its src as well as its id.
// Reply matching is by id (plus the answering device's mac, see reply-src.js).
// Every device may write the shared reply topic, so ids must be unguessable:
// a fresh random 31-bit id per request, never a counter.
const nextRpcId = () => { let id; do { id = crypto.randomInt(1, 0x7fffffff); } while (shellyRpcWaiters.has(id)); return id; };

// Shelly Gen2 topics: <prefix>/online (LWT), <prefix>/status/switch:N (state
// notifications), <prefix>/rpc (requests in), replies land on <src>/rpc.
// Since 2026-10-25 every request carries src = shabat-server/shelly-<mac>, so a
// unit answers on its OWN reply topic, and the broker ACL (pattern write
// shabat-server/%u/rpc — %u is the authenticated username shelly-<mac>) lets it
// write that one topic only: a unit's credentials can no longer forge a reply
// for another unit. The shared topic stays subscribed through the transition
// (a server still sending the old src, or a broker file not yet finalized).
const SHELLY_REPLY_TOPIC = 'shabat-server/rpc';
const SHELLY_REPLY_TOPICS = 'shabat-server/+/rpc';

export function connectMqtt() {
  if (client) return client;
  client = mqtt.connect(env.mqtt.url, {
    username: env.mqtt.username,
    password: env.mqtt.password,
    reconnectPeriod: 2000,
  });
  client.on('connect', () => {
    console.log('MQTT connected');
    client.subscribe([
      'dev/+/ack', 'dev/+/status', 'dev/+/exec', 'dev/+/schedule_ack',
      SHELLY_REPLY_TOPIC, SHELLY_REPLY_TOPICS, '+/online', '+/status/#',
    ], { qos: 1 });
  });
  client.on('error', (e) => console.error('MQTT error:', e.message));
  client.on('message', (topic, buf) => {
    handleMessage(topic, buf).catch((e) => console.error(`MQTT handler ${topic}:`, e));
  });
  return client;
}

async function handleMessage(topic, buf) {
  const m = /^dev\/([0-9a-f]{12})\/(ack|status|exec|schedule_ack)$/.exec(topic);
  if (!m) return handleShellyMessage(topic, buf);
  const [, uid, kind] = m;
  let payload;
  try {
    payload = JSON.parse(buf.toString('utf8'));
  } catch {
    return;
  }
  // A passive server only wants the acks for commands IT sent; everything the
  // devices report belongs to the primary (see role.js).
  if (!isPrimary()) {
    if (kind === 'ack') ackWaiters.get(Number(payload?.cmd_id))?.(payload);
    return;
  }
  if (kind === 'ack') return handleAck(uid, payload);
  if (kind === 'status') return handleStatus(uid, payload);
  if (kind === 'exec') return ingestExecReport(uid, payload);
  if (kind === 'schedule_ack') return handleScheduleAck(uid, payload);
}

// ── Shelly Gen2 over MQTT ───────────────────────────────────

// prefix 'shellypro2-80f3dac7deec' → device row (uid = the trailing mac).
async function shellyDeviceByPrefix(prefix) {
  const uid = prefix.slice(prefix.lastIndexOf('-') + 1);
  if (!/^[0-9a-f]{12}$/.test(uid)) return null;
  const [device] = await query(
    "SELECT * FROM devices WHERE device_uid = ? AND device_type = 'shelly'", [uid],
  );
  return device || null;
}

async function handleShellyMessage(topic, buf) {
  const text = buf.toString('utf8');

  const topicUid = replyTopicUid(topic); // per-unit reply topic → its mac; the shared one → null
  if (topic === SHELLY_REPLY_TOPIC || topicUid) {
    let payload;
    try { payload = JSON.parse(text); } catch { return; }
    const waiter = shellyRpcWaiters.get(Number(payload?.id));
    if (!waiter) return;
    // On a per-unit topic the broker vouches for the sender (only the unit
    // authenticated as shelly-<mac> may write shabat-server/shelly-<mac>/rpc), so
    // the topic's mac must be the unit we asked. The reply's src is checked as
    // well: one that names a different device than we asked is another server's
    // conversation that happens to share our id — never let it stand in for our
    // answer. The name is NOT always our prefix (fw 1.6.x answers
    // 'shellypro4pm-<mac>'), so compare the mac only — see reply-src.js.
    if ((topicUid && topicUid !== waiter.uid) || !replyIsFrom(payload.src, waiter.uid)) {
      console.warn(`MQTT rpc reply id ${payload.id} on ${topic} from ${payload.src} while waiting on ${waiter.prefix} — ignored`);
      return;
    }
    waiter.resolve(payload);
    touchDeviceSeen(waiter.uid);
    return;
  }

  // Births, deaths and state notifications are the fleet's diary — only the
  // primary writes it (a passive server on the same broker would double every
  // row and run the hello-time reconcile twice).
  if (!isPrimary()) return;

  const online = /^([\w.-]+)\/online$/.exec(topic);
  if (online) {
    const device = await shellyDeviceByPrefix(online[1]);
    if (!device) {
      // A prepared-but-unregistered unit dialing in (e.g. the file installer
      // finished without its final check) — the inventory records it the moment
      // it touches the system. Births can be RETAINED echoes of a dead session
      // (redelivered on every resubscribe), so only a unit that answers a live
      // RPC gets logged — the answer also supplies model/fw.
      const uid = online[1].slice(online[1].lastIndexOf('-') + 1);
      if (text === 'true' && /^[0-9a-f]{12}$/.test(uid)) {
        const info = await shellyMqttRpc(uid, 'Shelly.GetDeviceInfo', undefined, 4000).catch(() => null);
        if (info?.result) {
          if (!info.result.model) console.warn(`[mqtt] prepared unit ${uid} answered GetDeviceInfo without a model: ${JSON.stringify(info.result).slice(0, 300)}`);
          await query(
            `INSERT INTO prepared_devices (mac, model, fw_version) VALUES (?,?,?)
             ON DUPLICATE KEY UPDATE model = COALESCE(VALUES(model), model),
                                     fw_version = COALESCE(VALUES(fw_version), fw_version)`,
            [uid, info.result.model || null, info.result.ver || null],
          ).catch(() => { /* best-effort */ });
        }
      }
      return;
    }
    const isOnline = text === 'true';
    // last_seen_at means "the unit itself was heard". A death (LWT) is the
    // BROKER speaking — and a retained one is redelivered on every resubscribe,
    // so stamping it made every deploy look like a fresh report from a unit that
    // had been dark for weeks (found 2026-10-22: "דווח לאחרונה לפני 10 דקות"
    // on a unit offline since 8.10).
    await query(
      isOnline
        ? 'UPDATE devices SET is_online = 1, last_seen_at = UTC_TIMESTAMP() WHERE id = ?'
        : 'UPDATE devices SET is_online = 0 WHERE id = ?',
      [device.id],
    );
    if (Boolean(device.is_online) !== isOnline) {
      await query(
        'INSERT INTO device_events (device_id, event, payload) VALUES (?,?,?)',
        [device.id, isOnline ? 'online' : 'offline', JSON.stringify({ via: 'mqtt' })],
      );
    }
    // Back from an outage: pull the true channel states and settle the
    // occurrences the mirrored local jobs handled while we couldn't see them.
    // A device that's behind on schedules also gets its push right now — on a
    // flapping (filtered) line the connection may only live ~2 minutes, and the
    // per-minute tick retry can land entirely outside that window; the seconds
    // right after hello are the most reliable ones the device has.
    if (isOnline && !device.is_online) {
      // Registered before it ever connected: finish the hardware side now
      // (fw/model, real channel count, restore_last) before the usual reconcile.
      if (device.first_contact_pending) {
        const { firstContactShelly } = await import('../services/devices.js');
        await firstContactShelly(device).catch((e) => console.error(`shelly first contact ${device.device_uid}:`, e.message));
      }
      // The unit's own hotspot must not stay open (fresh unit, factory reset): read
      // its real AP state and close it with the unit's password when it is open.
      import('../services/shellyAp.js')
        .then(({ secureShellyAp }) => secureShellyAp(device, { reason: 'hello' }))
        .catch((e) => console.error(`shelly-ap ${device.device_uid}:`, e.message));
      const { reconcileShellyDevice } = await import('../services/shelly-schedules.js');
      // Reconcile (read the true states), then catch up: a Shabbat ON missed
      // during the outage is re-applied now, unless a hand switched it since.
      reconcileShellyDevice(device)
        .then(() => import('../scheduler/tick.js'))
        .then(({ catchUpDevice }) => catchUpDevice(device.id, { reason: 'hello' }))
        .catch((e) => console.error('shelly reconcile/catch-up:', e.message));
      if (device.sync_status !== 'synced') {
        pushScheduleToDevice(device.id).catch((e) => console.error('shelly hello sync:', e.message));
      }
    }
    return;
  }

  const status = /^([\w.-]+)\/status\/switch:(\d+)$/.exec(topic);
  if (status) {
    const device = await shellyDeviceByPrefix(status[1]);
    if (!device) return;
    let st;
    try { st = JSON.parse(text); } catch { return; }
    if (typeof st?.output !== 'boolean') return;
    touchDeviceSeen(device.device_uid);
    await query(
      `UPDATE relays SET current_state = ?, state_updated_at = UTC_TIMESTAMP()
       WHERE device_id = ? AND relay_no = ? AND deleted_at IS NULL`,
      [st.output ? 'on' : 'off', device.id, Number(status[2]) + 1],
    );
  }
}

// JSON-RPC request to a Shelly through the broker; resolves the device's reply
// or null on timeout (device offline / not connected to the broker).
export function shellyMqttRpc(deviceUid, method, params = undefined, timeoutMs = 5000) {
  // Sandbox (database is a copy of production): only allow-listed units may be changed.
  try { assertDeviceCommand(deviceUid, method); } catch (e) { return Promise.reject(e); }
  const prefix = `shellypro2-${deviceUid}`;
  const id = nextRpcId();
  return new Promise((resolve, reject) => {
    const req = { id, src: replySrcFor(deviceUid), method, ...(params ? { params } : {}) };
    const timer = setTimeout(() => {
      shellyRpcWaiters.delete(id);
      resolve(null);
    }, timeoutMs);
    shellyRpcWaiters.set(id, {
      prefix,
      uid: deviceUid,
      resolve: (reply) => {
        clearTimeout(timer);
        shellyRpcWaiters.delete(id);
        resolve(reply);
      },
    });
    connectMqtt().publish(`${prefix}/rpc`, JSON.stringify(req), { qos: 1 }, (err) => {
      if (err) {
        clearTimeout(timer);
        shellyRpcWaiters.delete(id);
        reject(err);
      }
    });
  });
}

// ── commands ────────────────────────────────────────────────

export function publishCommand(uid, payload) {
  try { assertDeviceCommand(uid, 'cmd'); } catch (e) { return Promise.reject(e); }
  return new Promise((resolve, reject) => {
    connectMqtt().publish(`dev/${uid}/cmd`, JSON.stringify(payload), { qos: 1 }, (err) => {
      if (err) reject(err); else resolve();
    });
  });
}

export function waitForAck(cmdId, timeoutMs) {
  return new Promise((resolve) => {
    const key = Number(cmdId);
    const timer = setTimeout(() => {
      ackWaiters.delete(key);
      resolve(null); // timeout
    }, timeoutMs);
    ackWaiters.set(key, (ack) => {
      clearTimeout(timer);
      ackWaiters.delete(key);
      resolve(ack);
    });
  });
}

async function handleAck(uid, ack) {
  const cmdId = Number(ack?.cmd_id);
  if (!Number.isInteger(cmdId)) return;

  // Relay state updates on EVERY ack — including late ones; the command row's
  // status is owned by whoever waited on it [D22].
  if (ack.state === 'on' || ack.state === 'off') {
    await query(
      `UPDATE relays r JOIN commands c ON c.relay_id = r.id
       SET r.current_state = ?, r.state_updated_at = UTC_TIMESTAMP()
       WHERE c.id = ?`,
      [ack.state, cmdId],
    );
  }
  const waiter = ackWaiters.get(cmdId);
  if (waiter) waiter(ack);
}

// ── status ingestion (§5.1) ─────────────────────────────────

async function handleStatus(uid, st) {
  const [device] = await query('SELECT * FROM devices WHERE device_uid = ?', [uid]);
  if (!device) return;
  const online = st.online !== false;

  await query(
    'UPDATE devices SET is_online = ?, last_seen_at = UTC_TIMESTAMP(), fw_version = COALESCE(?, fw_version) WHERE id = ?',
    [online ? 1 : 0, st.fw ?? null, device.id],
  );

  // device_events on online/offline EDGE transitions only, not every heartbeat.
  if (Boolean(device.is_online) !== online) {
    await query(
      'INSERT INTO device_events (device_id, event, payload) VALUES (?,?,?)',
      [device.id, online ? 'online' : 'offline', JSON.stringify({ rssi: st.rssi ?? null, ip: st.ip ?? null })],
    );
  }
  if (!online) return; // LWT — nothing else to ingest

  if (Array.isArray(st.relays)) {
    for (const r of st.relays) {
      if (r.state === 'on' || r.state === 'off') {
        await query(
          `UPDATE relays SET current_state = ?, state_updated_at = UTC_TIMESTAMP()
           WHERE device_id = ? AND relay_no = ? AND deleted_at IS NULL`,
          [r.state, device.id, Number(r.no)],
        );
      }
    }
    // Relay list vs declared hardware profile [D40].
    if (st.relays.length !== device.relay_count) {
      await query(
        "INSERT INTO device_events (device_id, event, payload) VALUES (?, 'error', ?)",
        [device.id, JSON.stringify({ kind: 'relay_count_mismatch', reported: st.relays.length, declared: device.relay_count })],
      );
    }
  }

  // [D41] exec report queue overflow surfaced as an error event.
  const dropped = Number(st.exec_dropped ?? 0);
  const prev = lastExecDropped.get(device.id) ?? 0;
  if (dropped > prev) {
    await query(
      "INSERT INTO device_events (device_id, event, payload) VALUES (?, 'error', ?)",
      [device.id, JSON.stringify({ kind: 'exec_reports_dropped', dropped, prev })],
    );
  }
  lastExecDropped.set(device.id, dropped);

  // Device missed a schedule push → re-push (retained delivery covers reconnect;
  // this covers a stale retained payload).
  if (Number(st.sched_version ?? 0) < Number(device.schedule_version)) {
    pushScheduleToDevice(device.id).catch((e) => console.error('re-push failed:', e.message));
  }

  await reconcileDevice(device.id, st.relays); // [D21]
}

// ── schedule sync (§5.3) ────────────────────────────────────

export async function pushScheduleToDevice(deviceId) {
  const [device] = await query(
    `SELECT id, device_uid, device_type, transport, ip_address, timezone, is_enabled,
            schedule_version, is_online
     FROM devices WHERE id = ?`,
    [deviceId],
  );
  if (!device || !device.device_uid) return; // unflashed [D31]: stays pending until UID set

  // Shelly: mirror the schedules into the device's OWN Schedule cron jobs so
  // occurrences fire even when the server/site internet is down; the server
  // stays the primary executor (scheduler tick). A failed write leaves
  // sync_status pending/error and the scheduler retries every tick.
  if (device.device_type === 'shelly') {
    const { syncShellyLocalSchedules, shellySyncFromHere } = await import('../services/shelly-schedules.js');
    if (!shellySyncFromHere(device)) return; // dev server: leave 'pending' for prod to claim
    const target = Number(device.schedule_version);
    try {
      await syncShellyLocalSchedules(device);
      await query(
        `UPDATE devices SET device_ack_version = GREATEST(device_ack_version, ?),
           sync_status = IF(schedule_version <= ?, 'synced', sync_status),
           sync_error  = IF(schedule_version <= ?, NULL, sync_error),
           last_pushed_at = UTC_TIMESTAMP()
         WHERE id = ?`,
        [target, target, target, deviceId],
      );
    } catch (e) {
      await query(
        "UPDATE devices SET sync_status = 'error', sync_error = ? WHERE id = ?",
        [`shelly local sync: ${e.message}`.slice(0, 250), deviceId],
      );
    }
    return;
  }

  const wire = await buildWirePayload(deviceId);
  assertDeviceCommand(device.device_uid, 'schedule'); // sandbox: only allow-listed units
  await new Promise((resolve, reject) => {
    connectMqtt().publish(`dev/${device.device_uid}/schedule`, JSON.stringify(wire), { qos: 1, retain: true }, (err) => {
      if (err) reject(err); else resolve();
    });
  });
  await query('UPDATE devices SET last_pushed_at = UTC_TIMESTAMP() WHERE id = ?', [deviceId]);

  // No ack in 60s WHILE ONLINE → sync error + admin alert; offline stays 'pending'
  // and the retained message syncs it on reconnect.
  clearTimeout(scheduleAckTimers.get(deviceId));
  scheduleAckTimers.set(deviceId, setTimeout(async () => {
    scheduleAckTimers.delete(deviceId);
    try {
      const [d] = await query('SELECT schedule_version, device_ack_version, is_online, sync_status FROM devices WHERE id = ?', [deviceId]);
      if (d && d.is_online && Number(d.device_ack_version) < Number(d.schedule_version)) {
        await query(
          "UPDATE devices SET sync_status = 'error', sync_error = ? WHERE id = ?",
          [`no schedule_ack for version ${d.schedule_version} within 60s`, deviceId],
        );
      }
    } catch (e) {
      console.error('schedule ack timer:', e.message);
    }
  }, SCHEDULE_ACK_TIMEOUT_MS));
}

async function handleScheduleAck(uid, ack) {
  const [device] = await query('SELECT id, schedule_version FROM devices WHERE device_uid = ?', [uid]);
  if (!device) return;
  const version = Number(ack?.version);
  if (!Number.isInteger(version)) return;

  if (ack.ok === false) {
    // Hash mismatch on the device → re-publish (§6.6).
    await query("UPDATE devices SET sync_status = 'error', sync_error = 'device rejected payload (hash mismatch)' WHERE id = ?", [device.id]);
    pushScheduleToDevice(device.id).catch(() => {});
    return;
  }
  // ACKs that EXACT version; an ack for an older version leaves 'pending' (newer push in flight).
  await query(
    `UPDATE devices SET device_ack_version = GREATEST(device_ack_version, ?),
       sync_status = IF(? >= schedule_version, 'synced', sync_status),
       sync_error  = IF(? >= schedule_version, NULL, sync_error)
     WHERE id = ?`,
    [version, version, version, device.id],
  );
  if (version >= Number(device.schedule_version)) {
    clearTimeout(scheduleAckTimers.get(device.id));
    scheduleAckTimers.delete(device.id);
  }
}

// Heartbeat for tick.js reachableForBackup: any sign of life from a unit
// (status message, RPC reply) refreshes devices.last_seen_at, at most once a
// minute per unit. Primary only — the diary has one writer.
const seenAt = new Map();
export function touchDeviceSeen(uid) {
  if (!uid || !isPrimary()) return;
  const now = Date.now();
  if (now - (seenAt.get(uid) || 0) < 60_000) return;
  seenAt.set(uid, now);
  query('UPDATE devices SET last_seen_at = UTC_TIMESTAMP() WHERE device_uid = ?', [uid]).catch(() => {});
}

export function brokerConnected() {
  return Boolean(client?.connected);
}
