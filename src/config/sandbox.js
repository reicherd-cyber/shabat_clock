// Sandbox: a server whose database is a COPY of production (deploy/refresh-dev-db.sh).
//
// A copy holds the real customers — their email addresses, phone numbers and the
// credentials of their devices. Without a guard, a test click on such a server would
// email a real customer, ring a real phone or switch a real boiler, and production
// (a different database now) would never know. So in sandbox mode everything that
// LEAVES the server is limited to an explicit allow-list from this server's own .env:
//
//   SANDBOX_EMAILS=me@example.com,other@example.com   who may receive email
//   SANDBOX_PHONES=0501234567,0587654321              who may get calls / WhatsApp
//   SANDBOX_DEVICES=a8032ab12345,c82b96aabbcc         Shelly MACs that may be commanded
//
// Anything else is printed to the console instead of being sent; a command to a
// device that is not listed is refused. Reading a device's state is always allowed.
//
// Sandbox is ON when either
//   - this server's .env says SANDBOX=1, or
//   - the database itself says it is a copy: the refresh script stamps the setting
//     `sandbox.copy_of_prod` into every copy, and initSandbox() reads it at startup.
// The second switch is the one that matters — it cannot be forgotten, because it
// travels with the data. A PRODUCTION server that finds the stamp refuses to start:
// it has been pointed at the wrong database.
export const SANDBOX_MARKER = 'sandbox.copy_of_prod';

const list = (v) => new Set(String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
// Phones compare by their last 9 digits: 0501234567 = +972501234567 = 972501234567.
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-9);
const macKey = (m) => String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '');

// Pure (unit-tested): the allow-lists of one environment.
export function sandboxConfig(env = process.env) {
  return {
    forced: env.SANDBOX === '1',
    emails: list(env.SANDBOX_EMAILS),
    phones: new Set([...list(env.SANDBOX_PHONES)].map(phoneKey).filter((k) => k.length === 9)),
    devices: new Set([...list(env.SANDBOX_DEVICES)].map(macKey).filter(Boolean)),
  };
}
export const emailIn = (cfg, to) => cfg.emails.has(String(to || '').trim().toLowerCase());
export const phoneIn = (cfg, phone) => { const k = phoneKey(phone); return k.length === 9 && cfg.phones.has(k); };
export const deviceIn = (cfg, uid) => { const k = macKey(uid); return Boolean(k) && cfg.devices.has(k); };

// Shelly RPC methods that only READ. Everything else changes the unit and needs the allow-list.
const READ_ONLY_RPC = /^(?:[A-Za-z0-9]+\.(?:Get[A-Za-z]*|List[A-Za-z]*|CheckForUpdate|Scan|DetectLocation)|Shelly\.ListMethods)$/;
export const isReadOnlyRpc = (method) => READ_ONLY_RPC.test(String(method || ''));

const cfg = sandboxConfig();
let on = cfg.forced;
let stamp = null;

export const sandboxOn = () => on;
export const sandboxInfo = () => ({ on, copy_of_prod: stamp, emails: cfg.emails.size, phones: cfg.phones.size, devices: cfg.devices.size });

export const emailAllowed = (to) => !on || emailIn(cfg, to);
export const phoneAllowed = (phone) => !on || phoneIn(cfg, phone);
export const deviceAllowed = (uid) => !on || deviceIn(cfg, uid);
// Throws for a device command the sandbox must not send (reads pass).
export function assertDeviceCommand(uid, method = 'Switch.Set') {
  if (!on || isReadOnlyRpc(method) || deviceIn(cfg, uid)) return;
  const e = new Error(`sandbox: device ${uid || '?'} is not in SANDBOX_DEVICES — ${method} not sent`);
  e.sandbox = true;
  throw e;
}

// Called once at startup, after migrations. `readMarker` returns the stamp's value (or '').
export async function initSandbox(readMarker, { nodeEnv = process.env.NODE_ENV || 'development' } = {}) {
  stamp = String((await readMarker()) || '').trim() || null;
  if (stamp && nodeEnv === 'production') {
    throw new Error(`This database is a COPY of production (${SANDBOX_MARKER}=${stamp}) — a production server must not run on it. Check DATABASE_URL.`);
  }
  if (stamp) on = true;
  if (on) {
    console.log(`[sandbox] ON${stamp ? ` — database is a copy of production (${stamp})` : ' (SANDBOX=1)'}: `
      + `email → ${cfg.emails.size} address(es), calls/WhatsApp → ${cfg.phones.size} phone(s), device commands → ${cfg.devices.size} unit(s); everything else stays on this server`);
  }
  return sandboxInfo();
}
