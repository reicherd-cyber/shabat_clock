// Remote-Shelly onboarding: everything a NEW Shelly at a remote site needs in order
// to dial our broker — broker credentials + ACL written here on the server, and a
// copy-paste script (PowerShell/bash) that a person on the device's LAN runs once.
// The script installs our device CA, fixes SNTP (a null clock fails all TLS — bit us
// on the first device), points MQTT at the broker, and reboots. After the reboot the
// admin wizard's regular MQTT probe finds the device and registration proceeds.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { errors } from '../config/errors.js';
import { query } from '../db/pool.js';
import { mosquittoPasswdHash, writeBrokerPasswdEntry } from './devices.js';
import { shellyModelName, stickerModelLabel } from './shelly-model.js';
import { apPasswordFor } from './shellyAp.js';
import { STICKER_SCRIPT } from './stickerScript.js';

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const generatePassword = (len = 24) =>
  Array.from({ length: len }, () => BASE62[crypto.randomInt(BASE62.length)]).join('');

// Idempotent: an existing block for this device is left as-is (password rewrites are
// fine — passwd entry is replaced wholesale by writeBrokerPasswdEntry).
// A unit may write its OWN reply topic only. The global pattern line (%u = the
// authenticated username shelly-<mac>) covers every unit, present and future, so
// a per-unit block grants just its command/status prefix. The pattern line is
// (re)asserted here so a fresh broker file is complete; the one-time migration
// of the live file is deploy/mqtt-reply-acl.sh.
export const REPLY_ACL_PATTERN = 'pattern write shabat-server/%u/rpc';
export const LEGACY_REPLY_ACL = 'topic write shabat-server/rpc';
export function ensureAclEntry(uid, aclFile = env.deviceBroker.aclFile) {
  if (!aclFile) return;
  const user = `shelly-${uid}`;
  let text = '';
  try { text = fs.readFileSync(aclFile, 'utf8'); } catch { /* new file */ }
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  // Transition (deploy/mqtt-reply-acl.sh add … finalize): while the file still
  // carries legacy shared-topic lines, a server on the old build may be asking
  // this unit with src 'shabat-server' — so a NEW unit gets the legacy line too,
  // or its replies to that server would be denied. Once finalize has stripped
  // the legacy lines, new blocks omit it; the file is the single source of truth.
  const transition = lines.includes(LEGACY_REPLY_ACL) || lines.includes('topic write shabat-server/#');
  let add = '';
  if (!lines.includes(REPLY_ACL_PATTERN)) add += `\n${REPLY_ACL_PATTERN}\n`;
  if (!lines.includes(`user ${user}`)) {
    add += `\nuser ${user}\ntopic readwrite shellypro2-${uid}/#\n${transition ? `${LEGACY_REPLY_ACL}\n` : ''}`;
  }
  if (add) fs.appendFileSync(aclFile, add);
}

function reloadBroker() {
  if (!env.deviceBroker.reloadCmd) return;
  execSync(env.deviceBroker.reloadCmd, { timeout: 10_000 });
}

// Time servers tried in order until the device's clock syncs — an unsynced clock
// makes the device reject the broker certificate ("not yet valid"), the failure
// mode that burned both real onboardings so far.
const SNTP_SERVERS = ['pool.ntp.org', 'time.google.com', 'time.cloudflare.com'];

// mDNS hostname prefixes by model family — the device announces itself as
// <model>-<mac>.local, so discovery tries each known model until one answers.
// The MQTT topic_prefix/client_id stays 'shellypro2-<mac>' for ALL models: it's
// a label our scripts write onto the device and the server/ACL expect — not
// something the hardware must match.
// Every Gen2 Pro/Plus switch model, most common first (each miss costs one
// ~4 s probe). A Pro 1 was "not found" on the home LAN until its prefix was here.
const MDNS_PREFIXES = [
  'shellypro4pm', 'shellypro2', 'shellypro1', 'shellypro2pm', 'shellypro1pm', 'shellypro3',
  'shellyplus2pm', 'shellyplus1pm', 'shellyplus1',
];
// The page's fallback model name when the server has not named the unit yet: the
// mDNS word it knows for sure → "Shelly Pro 4PM". Derived, not a second list.
const nameFromPrefix = (p) => { const m = /^shelly(pro|plus)(\d)(pm)?$/.exec(p); return m ? `Shelly ${m[1] === 'pro' ? 'Pro' : 'Plus'} ${m[2]}${m[3] ? 'PM' : ''}` : ''; };
const MODEL_NAMES = Object.fromEntries(MDNS_PREFIXES.map((p) => [p, nameFromPrefix(p)]));

// ---- Unit sticker (installer page end + admin) ------------------------------
// One page for every path: the top half is the זימנא logo (black on white — the
// thermal printer knows no colour), the bottom half the MAC (our key in the admin),
// the model and the date, plus our record (id · name) when the unit is a customer's.
// The size controls (src/web/public/sticker.js) are INLINED, allowed by their hash
// in the site CSP (services/stickerScript.js) — an external file kept arriving
// stale from one cache or another, with the controls dead. Without the script the
// page still prints at the built-in size. Printing is the browser's dialog, where
// the Xprinter XP-365B label printer takes the @page size as the label.
// The logo is read lazily and never fatal: a missing file costs the sticker its
// logo, not the installer routes that import this module.
let logoDataUri = null;
function logoUri() {
  if (logoDataUri !== null) return logoDataUri;
  try { logoDataUri = 'data:image/png;base64,' + fs.readFileSync(new URL('./assets/zimna-logo-print.png', import.meta.url)).toString('base64'); }
  catch { logoDataUri = ''; }
  return logoDataUri;
}
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// A JS string literal safe inside a <script> body: every "<" becomes <, so no
// "</script" (or "<!--") in the data can end the page's script.
const js = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
// The user's roll (measured 2026-11-09: 50 × 30 mm) comes first and is the default.
const STICKER_SIZES = [[50, 30], [40, 25], [40, 30], [58, 40], [60, 40]];
// Label geometry (twin of apply() in src/web/public/sticker.js — keep in step). The
// label is always laid out W×H; "rot" turns the whole label 90° inside an H×W page,
// for a driver whose paper form is reported the other way round (a label printer
// prints the page as given — the browser's landscape flip ends up across the roll).
const stickerSizeCss = (W, H, rot) => {
  const macMm = Math.min((W - 4) / 7.6, H * 0.21);
  const page = rot ? H + 'mm ' + W + 'mm' : W + 'mm ' + H + 'mm';
  return '@page{size:' + page + ';margin:0}#rot{width:' + page.replace(' ', ';height:') + '}#lab{width:' + W + 'mm;height:' + H + 'mm'
    + (rot ? ';transform:rotate(90deg) translateY(-100%)' : '') + '}.mac{font-size:' + macMm.toFixed(2) + 'mm}.sub,.who{font-size:' + (macMm * 0.45).toFixed(2) + 'mm}';
};
// auto: print at once with the remembered (or built-in) size and close after —
// the installer's button; the admin keeps the preview with the size controls.
export function stickerHtml({ mac, model, date, who, auto = false }) {
  model = stickerModelLabel(model); // זימנא 4 ערוצים, not Shelly Pro 4PM (the installer's placeholder passes through)
  const LOGO_DATA_URI = logoUri();
  const opts = STICKER_SIZES.map((s) => '<option value="' + s[0] + 'x' + s[1] + '">' + s[0] + '×' + s[1] + ' מ"מ</option>').join('');
  return '<!doctype html><html lang="he" dir="rtl"' + (auto ? ' data-auto="1"' : '') + '><head><meta charset="utf-8"><title>מדבקה ' + escHtml(mac) + '</title><style>'
    + 'body{font-family:system-ui,sans-serif;margin:0;background:#e9e5dd;color:#000}'
    + '#ctl{padding:10px 12px;background:#fff;border-bottom:1px solid #cfc9bb;display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:15px}'
    + '#ctl input[type=number]{width:58px;font-size:15px;padding:4px;text-align:center}#ctl select{font-size:15px;padding:4px}#ctl label{display:inline-flex;align-items:center;gap:4px}#ctl .adj{color:#6b655a}'
    + '#ctl button{font-size:16px;padding:8px 16px;border:0;border-radius:8px;background:#b3654a;color:#fff}'
    + '#hint{width:100%;color:#6b655a;font-size:13px}'
    + '#wrap{padding:16px;display:flex;justify-content:center}'
    + '#rot{position:relative;background:#fff;outline:1px dashed #999;overflow:hidden;margin:0 auto}'
    + '#lab{position:absolute;top:0;left:0;transform-origin:top left;background:#fff;box-sizing:border-box;overflow:hidden;display:flex;flex-direction:column}'
    + '#logo{flex:0 0 50%;box-sizing:border-box;padding:1.2mm 2mm .4mm;display:flex;align-items:center;justify-content:center;min-height:0}'
    + '#logo img{max-width:100%;max-height:100%;object-fit:contain}'
    + '#txt{flex:0 0 50%;box-sizing:border-box;padding:0 1.5mm 1mm;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:.5mm;min-height:0}'
    + '.mac{direction:ltr;font-family:Consolas,Menlo,monospace;font-weight:700;white-space:nowrap;line-height:1}'
    + '.sub{direction:rtl;white-space:nowrap}.who{font-weight:700;white-space:nowrap}.who:empty{display:none}'
    + '@media print{body{background:#fff}#ctl{display:none}#wrap{padding:0;display:block}#rot{outline:0}}'
    + '</style><style id="pg">' + stickerSizeCss(50, 30, false) + '</style></head><body>'
    + '<div id="ctl">גודל מדבקה: <select id="sz">' + opts + '<option value="custom">אחר</option></select>'
    + ' <input id="w" type="number" min="20" max="110" step="0.5" inputmode="decimal"> × <input id="h" type="number" min="10" max="200" step="0.5" inputmode="decimal"> מ"מ'
    + ' <label><input type="checkbox" id="rotchk"> סובב 90°</label>'
    // Fine position: the driver decides where the label sits inside its stock (liner edges,
    // sensor offset) — a half-millimetre nudge, remembered, lands every sticker centred.
    + ' <span class="adj">הזזה: ימינה/שמאלה <input id="dx" type="number" min="-10" max="10" step="0.5" inputmode="decimal"> למעלה/למטה <input id="dy" type="number" min="-10" max="10" step="0.5" inputmode="decimal"> מ"מ</span>'
    + ' <button id="pr">הדפס</button>'
    + '<div id="hint">בחלון ההדפסה: מדפסת המדבקות (Xprinter), שוליים "ללא" (מסיר גם את הכותרות), גודל נייר = גודל המדבקה (מגדירים פעם אחת בהעדפות המדפסת ב-Windows). יצא מסובב לרוחב הגליל? סמנו "סובב 90°". לא במרכז? הזיזו בחצאי מ"מ (ימינה/למעלה = חיובי, כשהלוגו קריא) — נשמר להדפסות הבאות.</div></div>'
    + '<div id="wrap"><div id="rot"><div id="lab"><div id="logo"><img alt="זימנא" src="' + LOGO_DATA_URI + '"></div>'
    + '<div id="txt"><div class="mac">' + escHtml(mac) + '</div><div class="sub">' + escHtml(model) + ' · ' + escHtml(date) + '</div><div class="who">' + escHtml(who) + '</div></div></div></div></div>'
    + '<script>' + STICKER_SCRIPT + '</script></body></html>';
}
// Our record for a unit's sticker: the devices row that OWNS this MAC right now —
// enabled and not returned to stock; pre-assigned units (first_contact_pending)
// included, unlike registeredDevice(). A removed MAC is deliberately not followed:
// a unit back in stock must never print its previous customer's name.
export async function stickerRecord(uid) {
  const [row] = await query(
    `SELECT id, name FROM devices
     WHERE device_uid = ? AND is_enabled = TRUE AND returned_to_stock_at IS NULL
     ORDER BY id DESC LIMIT 1`, [uid]);
  return row ? { id: row.id, name: row.name } : null;
}
// The unit's model for the sticker: the inventory row when there is one, else the
// unit itself (units registered before the inventory existed have no row).
async function stickerModel(uid) {
  const [prep] = await query('SELECT model FROM prepared_devices WHERE mac = ?', [uid]);
  let name = shellyModelName(prep?.model);
  if (!name) {
    try {
      const { shellyMqttRpc } = await import('../mqtt/client.js');
      const r = await shellyMqttRpc(uid, 'Shelly.GetDeviceInfo', undefined, 2500);
      name = shellyModelName(r?.result?.model);
    } catch { /* offline: the generic word */ }
  }
  return name || 'Shelly';
}
// Admin: a sticker for a device row (its own id · name, by whichever MAC it holds),
// for an inventory unit by MAC (no customer record, ever), or a test print (random
// MAC with a Shelly prefix) to dial in the label roll.
export async function stickerFor({ mac, device_id, test, auto = false }) {
  let uid = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  let dev = null;
  if (device_id) {
    const [row] = await query('SELECT id, name, device_uid, removed_uid FROM devices WHERE id = ?', [Number(device_id)]);
    if (!row) throw errors.notFound('NOT_FOUND', 'המכשיר לא נמצא');
    uid = String(row.device_uid || row.removed_uid || '').toLowerCase();
    dev = { id: row.id, name: row.name };
  }
  if (test && uid.length !== 12) uid = '2805a5' + crypto.randomBytes(3).toString('hex');
  if (uid.length !== 12) throw errors.validation('כתובת MAC לא תקינה', { mac: 'invalid' });
  let model = 'Shelly';
  if (!test) [dev, model] = await Promise.all([device_id ? dev : stickerRecord(uid), stickerModel(uid)]);
  const date = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const who = test ? 'מדבקת בדיקה' : dev ? 'מזהה ' + dev.id + (dev.name ? ' · ' + dev.name : '') : '';
  return stickerHtml({ mac: uid.toUpperCase(), model, date, who, auto });
}
const mdnsCandidates = (uid) => MDNS_PREFIXES.map((p) => `${p}-${uid}.local`);

// The RPC bodies are serialized server-side so the scripts stay dumb pipes — no
// quoting/escaping logic runs on the helper's machine.
function rpcBodies({ uid, password, ca }) {
  const { host, port } = env.deviceBroker;
  return {
    // Single call with append:false is a complete upload (data:null would DELETE).
    // The reply's {len} is echoed so a mangled upload is visible immediately.
    putCa: JSON.stringify({ id: 1, method: 'Shelly.PutUserCA', params: { append: false, data: ca } }),
    caLen: ca.length,
    // Last-resort fallback (prompt-gated in the script): TLS without server-cert
    // verification — still encrypted, still per-device credentials + topic ACL.
    mqttNoVerify: JSON.stringify({
      id: 5, method: 'MQTT.SetConfig', params: { config: { ssl_ca: '*' } },
    }),
    mqtt: JSON.stringify({
      id: 2,
      method: 'MQTT.SetConfig',
      params: {
        config: {
          enable: true, server: `${host}:${port}`,
          client_id: `shellypro2-${uid}`, topic_prefix: `shellypro2-${uid}`,
          user: `shelly-${uid}`, pass: password,
          ssl_ca: 'user_ca.pem', rpc_ntf: true, status_ntf: true,
        },
      },
    }),
    sntp: SNTP_SERVERS.map((s) =>
      JSON.stringify({ id: 3, method: 'Sys.SetConfig', params: { config: { sntp: { server: s } } } })),
    reboot: JSON.stringify({ id: 4, method: 'Shelly.Reboot' }),
  };
}

// Configure → reboot → wait for the device → verify clock (rotating time servers,
// each change needs its own reboot) → verify the broker connection. One green/red
// verdict at the end, so a non-technical helper can just read it back.
function powershellScript(uid, b) {
  const sntpArray = b.sntp.map((j) => `'${j}'`).join(', ');
  // Everything lives inside Main so failures throw (never `exit`, which closes a
  // pasted-into console window before anyone reads the verdict); the wrapper prints
  // the throw in red and always pauses at the end.
  return `# Shabat-Clock: one-time Shelly setup (device ${uid}). Run in PowerShell on the same Wi-Fi as the Shelly.
$ErrorActionPreference = 'Stop'
# Talk to the device directly — corporate/system proxies answer local addresses with
# their own pages and break every step (burned a real onboarding).
[System.Net.WebRequest]::DefaultWebProxy = $null
function Main {
  function Rpc($json) {
    # POST /rpc answers with a JSON-RPC envelope {id, src, result|error} — unwrap it.
    $r = Invoke-RestMethod -Uri ("http://{0}/rpc" -f $script:ip) -Method Post -ContentType 'application/json' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 8
    if ($null -ne $r -and $null -ne $r.PSObject.Properties['error'] -and $r.error) { throw ("Device returned error: " + $r.error.message) }
    if ($null -ne $r -and $null -ne $r.PSObject.Properties['result']) { return $r.result }
    return $r
  }
  function WaitBack {
    Write-Host 'Waiting for the device to restart...'
    Start-Sleep 5
    foreach ($i in 1..30) {
      try { Rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}' | Out-Null; return } catch { Start-Sleep 2 }
    }
    throw 'PROBLEM: device did not come back after reboot - check its power and IP.'
  }
  function ClockOk {
    foreach ($i in 1..10) {
      try { $s = Rpc '{"id":0,"method":"Sys.GetStatus"}'; if ($s.unixtime -gt 1700000000) { return $true } } catch {}
      Start-Sleep 2
    }
    return $false
  }
  # The device announces itself as <model>-<mac>.local on the LAN — try each known
  # model prefix, but only accept an answer that actually looks like a Shelly (some
  # routers hijack unresolved names and answer with their own web page).
  $candidates = @(${mdnsCandidates(uid).map((h) => `'${h}'`).join(', ')})
  $found = $false
  foreach ($c in $candidates) {
    $script:ip = $c
    Write-Host "Looking for the Shelly automatically ($c)..."
    try { if ((Rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}').mac) { $found = $true; break } } catch {}
  }
  if (-not $found) {
    $script:ip = Read-Host 'Not found automatically. Enter the Shelly IP address [press Enter for 192.168.33.1 = when connected to the Shelly own Wi-Fi hotspot]'
    if (-not $script:ip) { $script:ip = '192.168.33.1' }
  }
  Write-Host 'Checking device...'
  $info = Rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}'
  $mac = ($info.mac -replace '[^0-9a-fA-F]', '').ToLower()
  if (-not $mac) { throw 'PROBLEM: this address did not answer like a Shelly (the router may have answered instead). Run the script again and TYPE the device IP address (shown in the Shelly app under Device Information).' }
  if ($mac -ne '${uid}') { throw "PROBLEM: this is a different Shelly (MAC $mac, expected ${uid}). Wrong IP?" }
  $wifi = Rpc '{"id":0,"method":"Wifi.GetStatus"}'
  if ($wifi.status -ne 'got ip') {
    throw 'PROBLEM: the Shelly is not connected to the site Wi-Fi (no internet). Connect it to the Wi-Fi first (Shelly app > device > Wi-Fi settings), then run this script again.'
  }
  Write-Host 'Installing server certificate...'
  $ca = Rpc '${b.putCa}'
  Write-Host "Certificate stored: $($ca.len) bytes (expected ${b.caLen})"
  Write-Host 'Configuring server connection...'
  Rpc '${b.mqtt}' | Out-Null
  $sntp = @(${sntpArray})
  $clock = $false
  foreach ($cfg in $sntp) {
    Write-Host 'Setting time server and restarting...'
    Rpc $cfg | Out-Null
    try { Rpc '${b.reboot}' | Out-Null } catch {}
    WaitBack
    if (ClockOk) { $clock = $true; break }
    Write-Host 'Clock not synced yet - trying another time server...' -ForegroundColor Yellow
  }
  if (-not $clock) {
    throw 'PROBLEM: the device clock never synced (the router may block NTP/UDP-123). The server connection cannot work until the clock syncs. Report this exact message.'
  }
  Write-Host 'Clock OK. Verifying server connection...'
  foreach ($i in 1..30) {
    try { if ((Rpc '{"id":0,"method":"MQTT.GetStatus"}').connected) {
      Write-Host 'SUCCESS! The device is connected to the server.' -ForegroundColor Green
      return
    } } catch {}
    Start-Sleep 2
  }
  Write-Host 'The verified connection did not come up.' -ForegroundColor Yellow
  $ans = Read-Host 'Try again WITHOUT certificate verification (still encrypted)? y/n'
  if ($ans -ne 'y') {
    throw 'PROBLEM: server connection did not come up (certificate-verified mode). Report this.'
  }
  Rpc '${b.mqttNoVerify}' | Out-Null
  try { Rpc '${b.reboot}' | Out-Null } catch {}
  WaitBack
  Write-Host 'Verifying server connection (no-verify mode)...'
  foreach ($i in 1..30) {
    try { if ((Rpc '{"id":0,"method":"MQTT.GetStatus"}').connected) {
      Write-Host 'SUCCESS - BUT connected WITHOUT certificate verification. Report this exact sentence.' -ForegroundColor Yellow
      return
    } } catch {}
    Start-Sleep 2
  }
  throw 'PROBLEM: no connection even without certificate verification. Report this.'
}
try { Main } catch { Write-Host $_.Exception.Message -ForegroundColor Red }
Read-Host 'Finished - press Enter to close this window' | Out-Null
`;
}

function bashScript(uid, b) {
  return `#!/usr/bin/env bash
# Shabat-Clock: one-time Shelly setup (device ${uid}). Run on the same Wi-Fi as the Shelly.
set -uo pipefail
# Keep the verdict readable even when the terminal window closes on exit.
trap 'read -rp "Finished - press Enter to close this window: "' EXIT
rpc() { curl -sf --noproxy '*' --max-time 8 "http://$IP/rpc" -H 'Content-Type: application/json' -d "$1"; }
# The device announces itself as <model>-<mac>.local on the LAN — try each known
# model prefix, accepting only an answer that actually looks like a Shelly (routers
# may hijack unresolved names).
IP=''
for C in ${mdnsCandidates(uid).join(' ')}; do
  echo "Looking for the Shelly automatically ($C)..."
  IP="$C"
  rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}' 2>/dev/null | grep -q '"mac"' && break
  IP=''
done
if [ -z "$IP" ]; then
  read -rp 'Not found automatically. Enter the Shelly IP address [press Enter for 192.168.33.1 = when connected to the Shelly own Wi-Fi hotspot]: ' IP
  IP=\${IP:-192.168.33.1}
fi
wait_back() {
  echo 'Waiting for the device to restart...'
  sleep 5
  for i in $(seq 1 30); do rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}' >/dev/null 2>&1 && return 0; sleep 2; done
  echo 'Device did not come back after reboot — check its power and IP.'; exit 1
}
clock_ok() {
  for i in $(seq 1 10); do
    T=$(rpc '{"id":0,"method":"Sys.GetStatus"}' 2>/dev/null | grep -o '"unixtime" *: *[0-9]*' | grep -o '[0-9]*$' || true)
    [ -n "$T" ] && [ "$T" -gt 1700000000 ] && return 0
    sleep 2
  done
  return 1
}
echo 'Checking device...'
MAC=$(rpc '{"id":0,"method":"Shelly.GetDeviceInfo"}' | tr '[:upper:]' '[:lower:]' | grep -o '"mac" *: *"[0-9a-f:]*"' | grep -o '[0-9a-f]\\{2\\}\\(:\\?[0-9a-f]\\{2\\}\\)\\{5\\}' | tr -d ':')
[ "$MAC" = "${uid}" ] || { echo "This is a different Shelly (MAC $MAC, expected ${uid}). Wrong IP?"; exit 1; }
rpc '{"id":0,"method":"Wifi.GetStatus"}' | grep -q '"status" *: *"got ip"' || {
  echo 'PROBLEM: the Shelly is not connected to the site Wi-Fi (no internet).'
  echo 'Connect it to the Wi-Fi first (Shelly app > device > Wi-Fi settings), then run this script again.'
  exit 1
}
echo 'Installing server certificate...'
CA_REPLY=$(rpc '${b.putCa}') || { echo 'Certificate install failed'; exit 1; }
echo "Certificate stored: $CA_REPLY (expected len ${b.caLen})"
echo 'Configuring server connection...'
rpc '${b.mqtt}' >/dev/null || { echo 'MQTT config failed'; exit 1; }
CLOCK=0
while IFS= read -r CFG; do
  echo 'Setting time server and restarting...'
  rpc "$CFG" >/dev/null
  rpc '${b.reboot}' >/dev/null || true
  wait_back
  if clock_ok; then CLOCK=1; break; fi
  echo 'Clock not synced yet - trying another time server...'
done <<'SNTP_LIST'
${b.sntp.join('\n')}
SNTP_LIST
if [ "$CLOCK" != 1 ]; then
  echo 'PROBLEM: the device clock never synced (the router may block NTP/UDP-123).'
  echo 'The server connection cannot work until the clock syncs. Report this exact message.'
  exit 1
fi
echo 'Clock OK. Verifying server connection...'
for i in $(seq 1 30); do
  rpc '{"id":0,"method":"MQTT.GetStatus"}' 2>/dev/null | grep -q '"connected" *: *true' && { echo 'SUCCESS! The device is connected to the server.'; exit 0; }
  sleep 2
done
echo 'The verified connection did not come up.'
read -rp 'Try again WITHOUT certificate verification (still encrypted)? y/n: ' ANS
[ "$ANS" = 'y' ] || { echo 'PROBLEM: server connection did not come up (certificate-verified mode). Report this.'; exit 1; }
rpc '${b.mqttNoVerify}' >/dev/null
rpc '${b.reboot}' >/dev/null || true
wait_back
echo 'Verifying server connection (no-verify mode)...'
for i in $(seq 1 30); do
  rpc '{"id":0,"method":"MQTT.GetStatus"}' 2>/dev/null | grep -q '"connected" *: *true' && { echo 'SUCCESS - BUT connected WITHOUT certificate verification. Report this exact sentence.'; exit 0; }
  sleep 2
done
echo 'PROBLEM: no connection even without certificate verification. Report this.'
exit 1
`;
}

// Phone (Android/iPhone) variant: a self-contained HTML page the helper opens in the
// phone's browser on the device's Wi-Fi. Shelly fw 1.3.x answers CORS preflights but
// omits Access-Control-Allow-Origin on real responses, so the browser can SEND
// commands (no-cors, text/plain — the device parses the body regardless) but never
// READ a reply. The page therefore fires the config blind and gets its green/red
// verdict from OUR server instead (statusUrl → MQTT probe), which also catches the
// wrong-physical-device case by comparing the connected device's reported MAC.
//
// Two modes share the template:
//  - per-device: uid + RPC bodies + status URL baked in (b/statusUrl set, prepareUrl '')
//  - universal:  the helper types the MAC; the page asks the server to mint that
//    device's credentials at install time (GET prepareUrl&mac=..., authorized by the
//    installer token in the URL — a revocable installer_tokens row), then proceeds identically.
function htmlPage(uid, b, statusUrl, prepareUrl = '', broker = '', wifi = {}, apPass = '') {
  // Injected as JS string literals — the RPC bodies are JSON (no backticks/quotes issues
  // beyond '); JSON.stringify once more makes them safe literals.
  // JSON.stringify does NOT escape '<', so a value containing "</script>" would
  // break out of the inline script — escape it into a < literal.
  const inject = {
    uid: js(uid || ''),
    statusUrl: js(statusUrl || ''),
    prepareUrl: js(prepareUrl),
    broker: js(broker),
    wifiSsid: js(wifi.ssid || ''),
    wifiPass: js(wifi.pass || ''),
    apPass: js(apPass || ''),
    bodies: b ? js({ putCa: b.putCa, mqtt: b.mqtt, noVerify: b.mqttNoVerify, reboot: b.reboot, sntp: b.sntp }) : 'null',
  };
  return `<!doctype html>
<html dir="rtl" lang="he"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>חיבור Shelly — שעון שבת</title>
<style>
 body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#faf8f4;color:#2b2620;max-width:520px;margin-inline:auto}
 h1{font-size:20px;margin:0 0 4px}
 .mac{direction:ltr;display:inline-block;font-family:monospace;background:#efe9df;border-radius:8px;padding:2px 8px}
 .box{background:#fff;border:1px solid #e3ddd1;border-radius:14px;padding:14px;margin:12px 0}
 input{width:100%;box-sizing:border-box;font-size:18px;direction:ltr;text-align:center;padding:10px;border:1px solid #cfc9bb;border-radius:10px}
 button{width:100%;font-size:18px;padding:12px;border:0;border-radius:10px;background:#b3654a;color:#fff;margin-top:10px}
 button.alt{background:#fff;color:#2b2620;border:1px solid #cfc9bb}
 .net{display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;margin-top:6px;padding:10px 12px;font-size:16px;text-align:right;background:#fff;color:#2b2620;border:1px solid #cfc9bb;border-radius:10px}
 .net.sel{border-color:#3a7d44;background:#e5f2e7}
 .net small{color:#8a8377;font-size:13px;white-space:nowrap}
 button:disabled{opacity:.5}
 #log div{padding:3px 0;font-size:15px}
 .ok{color:#3a7d44}.bad{color:#b3372f}.warn{color:#a06a00}
 .verdict{font-size:18px;font-weight:700;border-radius:12px;padding:12px;margin-top:10px}
 .verdict.ok{background:#e5f2e7;color:#3a7d44}.verdict.bad{background:#f7e5e3;color:#b3372f}.verdict.warn{background:#f7efdc;color:#a06a00}
 .hidden{display:none}
 .itabs{display:flex;gap:6px;margin:8px 0 10px}
 .itab{width:auto;flex:1;font-size:15px;padding:8px 10px;margin:0;background:#fff;color:#2b2620;border:1px solid #cfc9bb}
 .itab.sel{background:#b3654a;color:#fff;border-color:#b3654a}
</style></head><body>
<h1>חיבור מכשיר Shelly לשעון שבת</h1>
<div>מכשיר: <span class="mac" id="uid">—</span></div>
<div class="box" id="httpsWarn" style="display:none;color:#b3372f;font-weight:600">
 הדף נפתח דרך אתר (https) ולכן הדפדפן יחסום את הגישה למכשיר.
 יש להוריד את הקובץ ולפתוח אותו מתיקיית ההורדות של הטלפון.
</div>
<div class="box">
 <b>איך מתקינים:</b> <span style="font-weight:normal;color:#8a8377">איך המכשיר יתחבר לרשת הביתית?</span>
 <div class="itabs" role="tablist">
  <button type="button" class="itab sel" data-k="wifi" role="tab" aria-selected="true" onclick="instTab('wifi')">ב-Wi-Fi</button>
  <button type="button" class="itab" data-k="cable" role="tab" aria-selected="false" onclick="instTab('cable')">בכבל רשת מהנתב</button>
 </div>
 <ol class="ipanel" data-k="wifi" style="margin:6px 0 0;padding-inline-start:18px">
  <li>חברו את הטלפון לרשת שהמכשיר משדר (...-Shelly, או ...-Zimna ביחידה שכבר הותקנה) ולחצו "התחל התקנה" —
   הדף מזהה את המכשיר לבד. (אם הטלפון שואל אם להישאר ברשת בלי אינטרנט — הישארו.)
   <div id="apBox" style="margin-top:6px;color:#a06a00">
    <b>הרשת של המכשיר מבקשת סיסמה?</b> יחידה שכבר חוברה לשרת מגינה על הרשת שלה.
    <span id="apKnown" class="hidden">הסיסמה: <b id="apPassTxt" dir="ltr"></b></span>
    <span id="apAsk">הקלידו את הקוד שבסוף שם הרשת (12 התווים אחרי המקף) או מהמדבקה:
     <input id="apMac" placeholder="למשל 2805A5CBCA34" style="margin-top:4px">
     <button type="button" id="apBtn" class="alt" style="font-size:15px;padding:8px">הצג סיסמה</button>
     <div id="apOut" dir="ltr" style="font-weight:700;margin-top:4px"></div></span>
   </div></li>
  <li>מלאו את פרטי ה-Wi-Fi הביתי ולחצו "חבר לרשת הביתית" — הדף מוודא במקום
   שהמכשיר באמת התחבר (סיסמה שגויה מתגלה מיד, כשקל לתקן).</li>
  <li>חברו את הטלפון בחזרה ל-Wi-Fi הביתי ולחצו "השלם התקנה" — יצירת פרטי
   החיבור, שליחת ההגדרות והבדיקה מול השרת רצות כולן משם. מעבר אחד לכל כיוון,
   בלי לחזור לרשת המכשיר.</li>
 </ol>
 <ol class="ipanel hidden" data-k="cable" style="margin:6px 0 0;padding-inline-start:18px">
  <li>חברו את המכשיר בכבל רשת לנתב. פתחו את הדף הזה במחשב או בטלפון שמחובר לאותה
   רשת ביתית (ב-Wi-Fi או בכבל — לא משנה) ולחצו "התחל התקנה" — הדף סורק את הרשת
   ומוצא את המכשיר לבד. לא נמצא? ברשימת המכשירים המחוברים בנתב הוא מופיע בשם כמו
   <span dir="ltr">ShellyPro4PM-XXXXXX</span> עם כתובת IP — הקלידו את השם או את הכתובת
   בשדה שנפתח.
   <div id="androidHint" class="hidden" style="margin-top:4px;color:#a06a00">
    <b>בטלפון אנדרואיד</b> הדפדפן לא מוצא מכשירים לפי שם ברשת הביתית: פתחו את רשימת
    המכשירים בנתב והקלידו את כתובת ה-IP של המכשיר בשדה שייפתח (או השתמשו במחשב / אייפון).
   </div></li>
  <li>השאירו את שם הרשת והסיסמה ריקים ולחצו "חבר לרשת הביתית" — הדף מזהה שהכבל
   מחובר וממשיך בלי Wi-Fi.</li>
  <li>לחצו "השלם התקנה" — המחשב או הטלפון כבר ברשת עם אינטרנט, אז יצירת פרטי החיבור,
   שליחת ההגדרות והבדיקה מול השרת רצות ישר משם.</li>
 </ol>
 <script>
 function instTab(k){
  for(const t of document.querySelectorAll('.itab')){const on=t.dataset.k===k;t.classList.toggle('sel',on);t.setAttribute('aria-selected',on?'true':'false')}
  for(const p of document.querySelectorAll('.ipanel'))p.classList.toggle('hidden',p.dataset.k!==k)
 }
 if(/Android/i.test(navigator.userAgent))document.getElementById('androidHint').classList.remove('hidden');
 </script>
 <div style="margin-top:8px;font-size:14px;color:#b3372f">
  ⚠ <b>חשוב:</b> אל תחברו את הנתב (ראוטר) לחשמל דרך ערוצי המכשיר — כל כיבוי של
  הערוץ ינתק את הבית מהאינטרנט ואת המכשיר מהשרת. בסוף ההתקנה יש כפתור בדיקה לזה.
 </div>
 <div style="margin-top:8px;font-size:14px;color:#a06a00">
  ⚠ <b>קו אינטרנט מסונן (נטפרי / אתרוג / רימון)?</b> המכשיר מתחבר לשרת בכתובת
  <span dir="ltr">${broker}</span>, שרוב הסינונים מעבירים. אם בכל זאת לא התחבר בסוף ההתקנה — בדקו רגע על
  נקודה חמה של טלפון, ואם שם זה עובד בקשו מספק הסינון להחריג את הכתובת הזו.
 </div>
 <div style="margin-top:10px">
  <div id="macHelp" class="hidden" style="font-size:14px;margin-bottom:6px">
   <b>מחוברים לרשת שהמכשיר משדר?</b> הדף מזהה את קוד המכשיר לבד — פשוט לחצו "התחל התקנה".
  </div>
  <details id="macFold" class="hidden" style="font-size:14px;margin-bottom:8px">
   <summary style="cursor:pointer"><b>לא מחוברים לרשת שהמכשיר משדר? לחצו כאן ›</b></summary>
   <div style="margin-top:6px">
    הדף סורק את הרשת הביתית ומוצא את המכשיר לבד. לא נמצא? ברשימת המכשירים המחוברים
    בנתב הוא מופיע בשם כמו <b dir="ltr">ShellyPro4PM-E08CFE955D44</b> ולידו כתובת IP —
    הקלידו כאן את השם המלא (כך נדע גם את הדגם), או רק את הקוד שאחרי המקף
    (<b dir="ltr">E08CFE955D44</b>), ואז נחפש לפי כל הדגמים.
   </div>
   <input id="mac" placeholder="שם הרשת שהמכשיר משדר או קוד המכשיר (MAC)" style="margin-top:6px">
  </details>
  <input id="ip" class="hidden" placeholder="כתובת IP של המכשיר">
  <div id="foundBox" class="hidden" style="margin-top:8px;font-size:15px;font-weight:700;background:#e5f2e7;color:#3a7d44;border-radius:10px;padding:8px 12px">
   ✓ קוד המכשיר זוהה: <b id="foundMac" dir="ltr"></b>
  </div>
  <div id="wifiBlock" class="hidden" style="margin-top:8px;font-size:14px">
   <b>פרטי ה-Wi-Fi הביתי</b> — יישלחו למכשיר עם שאר ההגדרות והוא יתחבר לרשת לבד.
   <div id="wifiPick" class="hidden" style="margin-top:6px">
    <div id="wifiListNote" style="color:#8a8377">רשתות שהמכשיר רואה — הקישו על הרשת הביתית:</div>
    <div id="wifiList"></div>
    <button id="wifiScan" type="button" class="alt" style="font-size:15px;padding:8px">סרוק שוב</button>
   </div>
   <input id="wifiSsid" placeholder="שם רשת ה-Wi-Fi הביתית (או בחרו מהרשימה)" style="margin-top:6px">
   <input id="wifiPass" placeholder="סיסמת ה-Wi-Fi" style="margin-top:6px">
   <div style="margin-top:4px;color:#8a8377">המכשיר כבר מחובר ל-Wi-Fi הביתי או בכבל רשת? השאירו ריק.</div>
  </div>
  <button id="go">התחל התקנה</button>
 </div>
</div>
<div class="box hidden" id="progress"><div id="log"></div><div id="verdict"></div><div id="actions"></div></div>
<script>
let UID=${inject.uid}, STATUS_URL=${inject.statusUrl}, B=${inject.bodies};
const PREPARE_URL=${inject.prepareUrl}, BROKER=${inject.broker};
const AP_PASS=${inject.apPass};
let IP='', sntpIdx=0, PROVISIONED=false, DEVIP='', STA_IP='';
let SERVER_DEV=null, SERVER_MODEL='', ROUTER_OFFERED=false; // our record + model name for the unit (from the server check) · the router check is on offer
const ANDROID=/Android/i.test(navigator.userAgent); // no mDNS in Android Chrome — .local lookups fail there
// Model word of the unit ('shellypro1'…), learned from its device id over the
// hotspot or from the network name the installer typed. Known → the LAN lookup
// asks for that one name instead of walking every model prefix (~4 s each).
let MODEL='';
const $=(id)=>document.getElementById(id);
if(UID)$('uid').textContent=UID;
if(PREPARE_URL){$('macFold').classList.remove('hidden');$('macHelp').classList.remove('hidden')}
else{$('wifiBlock').classList.remove('hidden')}
// The admin's saved home Wi-Fi rides the file as an editable prefill.
const DEF_SSID=${inject.wifiSsid}, DEF_PASS=${inject.wifiPass};
if(DEF_SSID&&!$('wifiSsid').value)$('wifiSsid').value=DEF_SSID;
if(DEF_PASS&&!$('wifiPass').value)$('wifiPass').value=DEF_PASS;
// Two stages (universal mode): identify the device first, ask for Wi-Fi only after
// "קוד המכשיר זוהה" — mixing both on one screen confused real installs.
let STAGE=PREPARE_URL?'detect':'install';
// Accepts any model's SSID ("ShellyPro2-80F3DAC8DCA8", "ShellyPro4PM-..."),
// "80F3DAC8DCA8", or a colon-separated MAC — the part after the last dash wins
// so the letters/digits of the model name don't pollute it.
function parseMac(v){const s=v.trim().toLowerCase();const tail=s.includes('-')?s.slice(s.lastIndexOf('-')+1):s;const hex=tail.replace(/[^0-9a-f]/g,'');return hex.length===12?hex:s.replace(/[^0-9a-f]/g,'')}
// The model word in front of the dash ("ShellyPro1-8C4F00D91928" → 'shellypro1');
// '' when only a bare code/MAC was given.
function parseModel(v){const s=v.trim().toLowerCase();if(!s.includes('-'))return '';const head=s.slice(0,s.lastIndexOf('-')).replace(/[^a-z0-9]/g,'');return head.startsWith('shelly')?head:''}
// LAN names to try: the unit's own model name first when known (one hit, no walk),
// then the rest of the list — a mistyped word ("ShellyPro4-…") must not lose a
// unit the full walk would have found.
const ALL_PREFIXES=${JSON.stringify(MDNS_PREFIXES)};
const MODEL_NAMES=${JSON.stringify(MODEL_NAMES)};
const STICKER_TPL=${js(stickerHtml({ mac: '__MAC__', model: '__MODEL__', date: '__DATE__', who: '__WHO__', auto: true }))};
function knownModel(){return MODEL||parseModel($('mac').value)}
function mdnsNames(uid){const m=knownModel();const list=m?[m].concat(ALL_PREFIXES.filter(p=>p!==m)):ALL_PREFIXES;return list.map(p=>p+'-'+uid+'.local')}
if(location.protocol==='https:')$('httpsWarn').style.display='block';
const log=(t,cls)=>{const d=document.createElement('div');d.textContent=t;if(cls)d.className=cls;$('log').appendChild(d);d.scrollIntoView()};
const esc=(v)=>String(v).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const verdict=(t,cls)=>{$('verdict').innerHTML='<div class="verdict '+cls+'">'+t+'</div>'};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
// no-cors: an opaque response still resolves = the device answered; reject = unreachable.
async function ping(ip,ms){try{await fetch('http://'+ip+'/rpc/Shelly.GetDeviceInfo',{mode:'no-cors',cache:'no-store',signal:AbortSignal.timeout(ms||4000)});return true}catch{return false}}
// WebSocket RPC is the one readable channel: HTTP replies lack CORS headers (the
// browser can send but never read them — the reason the MAC is typed by hand),
// but ws://<ip>/rpc has no such restriction, so the page can interrogate the
// device: its MAC, and whether it is already provisioned for our broker.
function wsRpc(ip,method,timeoutMs){return new Promise((res)=>{
 let ws,done=false;const fin=(v)=>{if(done)return;done=true;try{ws&&ws.close()}catch(e){}res(v)};
 try{ws=new WebSocket('ws://'+ip+'/rpc')}catch(e){return res(null)}
 const id=Math.floor(Math.random()*1e9)+1; // the device also pushes NotifyStatus frames on this socket — only OUR reply counts
 const t=setTimeout(()=>fin(null),timeoutMs||5000);
 ws.onopen=()=>{try{ws.send(JSON.stringify({id:id,src:'installer',method:method}))}catch(e){clearTimeout(t);fin(null)}};
 ws.onmessage=(e)=>{let m=null;try{m=JSON.parse(e.data)}catch(err){return}
  if(!m||m.id!==id)return; // a notification or someone else's reply — keep waiting
  clearTimeout(t);fin(m.error?null:(m.result||null))};
 ws.onerror=()=>{clearTimeout(t);fin(null)};
})}
// LAN auto-discovery (no hotspot, nothing typed): the device announces
// <model>-<mac>.local on the home network. A per-device file knows its MAC; the
// universal file asks the server which units are awaiting install (prepared
// stock + offline-assigned) and probes all their names in parallel — one ~5 s
// wait instead of reading a MAC off a sticker that is not there.
async function lanSweep(){
 let names=[];
 if(UID)names=mdnsNames(UID);
 else if(PREPARE_URL){
  try{
   const r=await fetch(PREPARE_URL+'&candidates=1',{cache:'no-store',signal:AbortSignal.timeout(6000)});
   const j=r.ok?await r.json():null;
   // Known-model units first (one name each) so an unknown-model unit's nine
   // guesses never crowd a real candidate out of the cap.
   const cs=(j&&j.candidates)||[];
   for(const c of cs)if(c.prefix)names.push(c.prefix+'-'+c.uid+'.local');
   for(const c of cs)if(!c.prefix)for(const p of ALL_PREFIXES)names.push(p+'-'+c.uid+'.local');
  }catch(e){}
 }
 names=names.slice(0,100);
 if(!names.length)return null;
 log('סורק את הרשת הביתית ('+names.length+' שמות)...');
 const hits=await Promise.all(names.map(async(n)=>{const m=await wsMac(n);return m?{mac:m,host:n}:null}));
 return hits.find(Boolean)||null;
}
// Per-MAC identity from each unit's own GetDeviceInfo: the LAN sweep asks many
// units in parallel, so a single "last answer" variable would attach one
// unit's model to another's MAC. Model is the model CODE only (SPSW-…), never
// the app name; firmware is ver only (fw_id is a build string).
const INFO_BY_MAC={};
async function wsMac(ip){const r=await wsRpc(ip,'Shelly.GetDeviceInfo');if(!r)return null;const m=String(r.mac||'').toLowerCase().replace(/[^0-9a-f]/g,'');if(m.length!==12)return null;INFO_BY_MAC[m]={model:String(r.model||''),fw:String(r.ver||''),word:parseModel(String(r.id||''))};return m}
// Identity line + clock, read off the unit and reported to the server, so a unit
// that never completes its secure connection is still identified in the
// inventory and the server log. A firmware below 1.0 cannot hold our CA; an
// unsynced clock makes the server certificate look invalid to the device.
async function identify(ip,mac){
 const info=INFO_BY_MAC[mac]||{};
 if(info.word)MODEL=info.word;
 const st=await wsRpc(ip,'Sys.GetStatus');
 const t=st&&Number(st.unixtime)||0;const clockOk=t>1700000000;
 const fw=info.fw||'';const model=info.model||'';
 log('זיהוי: דגם '+(model||'לא ידוע')+' · קושחה '+(fw||'לא ידועה')+' · שעון '+(clockOk?'מסונכרן':(t?'לא מסונכרן ('+t+')':'לא ידוע')),clockOk?'ok':'warn');
 if(fw&&/^0\./.test(fw))log('קושחה ישנה ('+fw+') — יש לעדכן את המכשיר לפני ההתקנה (באפליקציית Shelly או דרך האינטרנט של המכשיר), אחרת החיבור המאובטח לשרת לא ייפתח.','warn');
 if(st&&!clockOk)log('השעון במכשיר לא מסונכרן — עד שיקבל שעה משרת זמן, חיבור מאובטח לשרת עלול להיכשל. בקו מסונן בקשו לפתוח NTP (UDP 123).','warn');
 try{
  const q='&report=1&model='+encodeURIComponent(model)+'&fw='+encodeURIComponent(fw)+'&unixtime='+encodeURIComponent(t||'');
  const u=PREPARE_URL?PREPARE_URL+'&mac='+encodeURIComponent(mac)+q:(STATUS_URL?STATUS_URL+q:'');
  if(u)fetch(u,{cache:'no-store',signal:AbortSignal.timeout(6000)}).catch(()=>{});
 }catch(e){}
}
// After a failed server check, when the phone can still reach the unit: what the
// unit itself says about its clock and its broker connection.
// Returns {reached, clockOk, connected} so finish() can shape its verdict.
async function deviceDiag(){
 // IP is where the page last reached the unit (the home LAN after the Wi-Fi
 // hop); DEVIP is the hotspot it was found on, dead once the unit moved.
 const ip=IP||DEVIP;if(!ip)return {reached:false};
 log('מתשאל את המכשיר עצמו ('+ip+')...');
 const [st,ms,mc]=await Promise.all([wsRpc(ip,'Sys.GetStatus'),wsRpc(ip,'MQTT.GetStatus'),wsRpc(ip,'MQTT.GetConfig')]);
 if(!st&&!ms&&!mc){log('לא ניתן לתשאל את המכשיר מהרשת הזו (הטלפון ברשת אחרת?)','warn');return {reached:false}}
 const t=st&&Number(st.unixtime)||0;const clockOk=t>1700000000;
 log('אבחון מהמכשיר: שעון '+(clockOk?'מסונכרן':'לא מסונכרן')+' · MQTT '+(ms&&ms.connected?'מחובר':'לא מחובר')+(mc?' · שרת '+(mc.server||'?')+' · אימות תעודה '+(mc.ssl_ca||'כבוי'):''),(ms&&ms.connected)?'ok':'warn');
 return {reached:true,clockOk:clockOk||!st,connected:!!(ms&&ms.connected)};
}
// Encrypted without server-certificate verification: the fallback for a line
// that blocks time servers (firmware 1.3 refuses our certificate until the
// clock is set). Still TLS, still per-unit credentials and topic ACL.
async function noVerifyAndCheck(){
 log('מגדיר חיבור מוצפן ללא אימות תעודה ומאתחל...');
 await rpc(B.noVerify);await rpc(B.reboot).catch(()=>{});await waitBack();
 const r2=await serverCheck(90);
 if(r2==='ok')verdict('מחובר ✓ — מוצפן, ללא אימות תעודת השרת (הקו חוסם שרתי זמן). דווחו על כך למנהל המערכת.','warn');
 else verdict('אין חיבור גם ללא אימות תעודה. צלמו מסך ודווחו.','bad');
}
// Upgrade first (owner's request 2026-12-26): a 1.3.x unit needs ~85 s after EVERY
// restart before its clock lets it accept our certificate (measured: 82–93 s),
// and it is updated at the end of the install anyway. So when the unit already
// has internet (home network, not its hotspot) the update runs BEFORE the first
// connection: its own restart applies the server config, and the new firmware
// connects without the clock. false = nothing started, carry on as before;
// true = back on a new version; 'late' = started but not back yet — the caller
// must NOT restart the unit (it may be writing the firmware).
async function upgradeFirst(){
 if(!IP||isHotspot(IP))return false;
 const mac=String(parseMac($('mac').value)||'').toLowerCase();
 const from=String((INFO_BY_MAC[mac]||{}).fw||'');const v=from.split('.');
 if(!from||Number(v[0])>1||(Number(v[0])===1&&Number(v[1])>=6))return false;
 log('קושחה ישנה ('+from+') — בודק אם יש עדכון, כדי לדלג על ההמתנה לשעון...');
 const chk=await wsRpc(IP,'Shelly.CheckForUpdate',20000);
 const next=chk&&chk.stable&&chk.stable.version;
 if(!next){log('המכשיר לא מצא עדכון כרגע — ממשיך בהתקנה הרגילה.','warn');return false}
 try{await rpc(JSON.stringify({id:8101,method:'Shelly.Update',params:{stage:'stable'}}))}
 catch(e){log('העדכון לא התחיל — ממשיך בהתקנה הרגילה.','warn');return false}
 log('מעדכן קושחה '+from+' ← '+next+' לפני החיבור לשרת — המכשיר מוריד, מתקין ומאתחל (כ-2 עד 4 דקות). לא לנתק אותו מהחשמל.');
 const until=Date.now()+300000;await sleep(15000);
 while(Date.now()<until){
  const r=await wsRpc(IP,'Shelly.GetDeviceInfo',4000);const now=r&&String(r.ver||'');
  if(now&&now!==from){INFO_BY_MAC[mac]=Object.assign({},INFO_BY_MAC[mac],{fw:now});log('המכשיר חזר בגרסה '+now+' ✓','ok');return true}
  await sleep(4000);
 }
 log('העדכון עדיין לא הסתיים — ממשיך לבדוק מול השרת בלי לאתחל את המכשיר.','warn');return 'late';
}
// Firmware 1.3.x checks the server certificate's dates, so the unit needs the
// time BEFORE its first secure connection (1.6 does not). Wait for the clock,
// rotate time servers (each needs its own reboot), and report. true = synced.
async function ensureClock(){
 if(!IP)return true;
 // A firmware from 1.6 on connects without the clock (see above) — nothing to wait for.
 const fw=String((INFO_BY_MAC[String(parseMac($('mac').value)||'').toLowerCase()]||{}).fw||'').split('.');
 if(Number(fw[0])>1||(Number(fw[0])===1&&Number(fw[1])>=6)){log('קושחה '+fw.join('.')+' — אין צורך להמתין לשעון.','ok');return true}
 log('ממתין שהמכשיר יקבל שעה משרת הזמן (בדרך כלל כמה שניות, עד כשתי דקות)...');
 // Patience first, restarts last: a unit on a weak Wi-Fi link loses the single
 // time packet again and again, and each restart throws the wait away (a real
 // 1.3.2 Pro 2 at -82 dBm, 2026-12-26). So the first server gets two minutes,
 // a replacement one. The server is asked too: a unit that connected is done,
 // whatever its clock says.
 for(let round=0;;round++){
  const until=Date.now()+(round===0?120000:60000);
  for(let i=0;Date.now()<until;i++){
   const st=await wsRpc(IP,'Sys.GetStatus',3000);
   if(st&&Number(st.unixtime)>1700000000){log('השעון מסונכרן ✓','ok');return true}
   if(i%3===2&&STATUS_URL){try{const r=await(await fetch(STATUS_URL,{cache:'no-store',signal:AbortSignal.timeout(4000)})).json();if(r.connected&&r.mac_ok){log('המכשיר כבר מחובר לשרת ✓','ok');return true}}catch(e){}}
   await sleep(2000);
  }
  if(sntpIdx>=B.sntp.length-1)return false;
  sntpIdx++;log('השעון עדיין לא מסונכרן — מגדיר שרת זמן חלופי ('+(sntpIdx+1)+'/'+B.sntp.length+') ומאתחל...','warn');
  await rpc(B.sntp[sntpIdx]);await rpc(B.reboot).catch(()=>{});
  if(!(await waitBack()))return false;
 }
}
// ── Wi-Fi scan, shared: one in-flight scan at a time, result reused for 90 s ──
// (the picker and the send step would otherwise scan twice back to back, and the
// device rejects a scan while one runs). Returns the deduped networks, strongest
// first, with the device's OWN hotspot removed (matched by its MAC suffix), or
// null when the device could not be asked. Hidden networks (empty SSID) are
// dropped — nothing to show or match; the "send anyway" path covers them.
let SCAN={ip:'',at:0,nets:null,inflight:null};
async function scanSsids(ip){
 if(SCAN.inflight&&SCAN.ip===ip)return SCAN.inflight;
 if(SCAN.nets&&SCAN.ip===ip&&Date.now()-SCAN.at<90000)return SCAN.nets;
 SCAN.ip=ip;
 SCAN.inflight=(async()=>{
  const scan=await wsRpc(ip,'Wifi.Scan',15000);
  const mine=(parseMac($('mac').value)||UID||'').toLowerCase();
  const best=new Map();
  for(const r of (scan&&Array.isArray(scan.results))?scan.results:[]){
   const ssid=String(r.ssid||'');if(!ssid)continue;
   if(mine&&ssid.toLowerCase().replace(/[^0-9a-z]/g,'').endsWith(mine))continue; // the device's own hotspot
   const cur=best.get(ssid);if(!cur||Number(r.rssi)>Number(cur.rssi))best.set(ssid,r);
  }
  const nets=scan?[...best.values()].sort((a,b)=>Number(b.rssi)-Number(a.rssi)):null;
  SCAN={ip:ip,at:Date.now(),nets:nets,inflight:null};
  return nets;
 })();
 return SCAN.inflight;
}
const squash=(x)=>String(x).split(' ').join('').toLowerCase();
// How strongly the DEVICE hears a network (its own scan) — null when unknown.
function netRssi(ssid){const n=(SCAN.nets||[]).find(x=>x.ssid===ssid);return n&&Number.isFinite(Number(n.rssi))?Number(n.rssi):null}
const WEAK_RSSI=-75;
// The device's own scan settles the EXACT network name. SSIDs may carry spaces
// the installer can't see — a real "david 2.4 " ended in a space, the trimmed
// name matched nothing, and the device sat on "connecting" forever (2026-10-12).
// Returns { ssid, seen: true|false|null (scan unavailable), list }.
async function resolveSsid(ip,typed){
 const want=String(typed||'').trim();
 const nets=await scanSsids(ip);
 if(!nets)return {ssid:want,seen:null,list:[]};
 const seen=nets.map(n=>n.ssid);
 if(seen.includes(typed))return {ssid:typed,seen:true,list:seen};
 if(seen.includes(want))return {ssid:want,seen:true,list:seen};
 // Loosest last: ignore every space and the case ("david2.4" ↔ "david 2.4 ").
 const loose=seen.find(x=>x.trim()===want)||seen.find(x=>x.trim().toLowerCase()===want.toLowerCase())||seen.find(x=>squash(x)===squash(want));
 if(loose){log('שם הרשת המדויק לפי סריקת המכשיר הוא "'+loose+'" (כולל רווחים ואותיות) — משתמש בו.','warn');return {ssid:loose,seen:true,list:seen}}
 return {ssid:want,seen:false,list:seen};
}
// Network picker: the shared scan, tapped into the SSID field EXACTLY as
// broadcast (spaces and all). Built with DOM calls, never innerHTML — an SSID
// is untrusted text.
function signalWord(rssi){return rssi>=-60?'חזק':rssi>=-75?'בינוני':'חלש'}
async function scanNetworks(ip,force){
 const pick=$('wifiPick'),list=$('wifiList'),note=$('wifiListNote'),btn=$('wifiScan');
 pick.classList.remove('hidden');btn.disabled=true;note.textContent='סורק רשתות מהמכשיר...';
 if(force)SCAN.at=0;
 const nets=await scanSsids(ip);
 btn.disabled=false;
 while(list.firstChild)list.removeChild(list.firstChild);
 if(!nets||!nets.length){note.textContent=nets?'המכשיר לא רואה רשתות כרגע — נסו לסרוק שוב או הקלידו את השם ידנית.':'לא ניתן לסרוק מהמכשיר — הקלידו את שם הרשת ידנית.';return}
 note.textContent='רשתות שהמכשיר רואה — הקישו על הרשת הביתית:';
 const typed=$('wifiSsid').value;
 for(const n of nets){
  const b=document.createElement('button');b.type='button';b.className='net';
  const name=document.createElement('span');name.textContent=n.ssid;name.dir='auto';
  const meta=document.createElement('small');meta.textContent=(Number(n.auth)===0?'פתוחה · ':'')+signalWord(Number(n.rssi))+' ('+n.rssi+' dBm)';
  b.appendChild(name);b.appendChild(meta);
  if(n.ssid===typed||squash(n.ssid)===squash(typed))b.classList.add('sel');
  b.onclick=()=>{$('wifiSsid').value=n.ssid;for(const x of list.children)x.classList.remove('sel');b.classList.add('sel');$('wifiPass').focus()};
  list.appendChild(b);
 }
}
$('wifiScan').onclick=()=>{if(DEVIP)scanNetworks(DEVIP,true)};
function wifiFailText(ssid,r,st){
 if(r&&r.seen===false)return 'המכשיר לא רואה רשת בשם "'+esc(ssid)+'". רשתות שהמכשיר כן רואה: '+(r.list.length?r.list.map(esc).join(', '):'אין')+'. בדקו את השם (המכשיר קולט רק 2.4GHz) — או, אם זו רשת מוסתרת, שלחו בכל זאת.';
 if(r&&r.seen===true){
  // Not every failed join is a wrong password: a weak link fails the same way,
  // and a unit that did not answer the status question told us nothing.
  const sig=netRssi(ssid);
  if(sig!==null&&sig<WEAK_RSSI)return 'המכשיר רואה את הרשת "'+esc(ssid)+'" אבל לא הצליח להתחבר אליה. הקליטה במקום שבו המכשיר נמצא חלשה ('+sig+' dBm) — זו כנראה הסיבה. קרבו את המכשיר לנתב או חברו אליו כבל רשת, ולחצו שוב. אם לא בטוחים בסיסמה — בדקו גם אותה. אתם עדיין על רשת המכשיר.';
  if(!(st&&st.status))return 'המכשיר רואה את הרשת "'+esc(ssid)+'" אבל לא ענה כשנשאל אם התחבר — ייתכן שהוא עדיין מתחבר, שהקליטה חלשה, או שהסיסמה שגויה. המתינו כמה שניות ולחצו שוב; אם זה חוזר — בדקו את הסיסמה. אתם עדיין על רשת המכשיר.';
  return 'המכשיר רואה את הרשת "'+esc(ssid)+'" אבל לא הצליח להתחבר אליה (מצב: '+esc(st.status)+') — כנראה סיסמה שגויה. תקנו ולחצו שוב — אתם עדיין על רשת המכשיר.';
 }
 return 'המכשיר לא הצליח להתחבר לרשת "'+esc(ssid)+'" — כנראה שם רשת או סיסמה שגויים. תקנו את הפרטים ולחצו שוב (אתם עדיין על רשת המכשיר — אפשר לתקן מיד).';
}
// The server-side config every path writes: certificate, broker, time server.
// Callers add Wi-Fi (optional) and the reboot.
async function sendServerConfig(){
 log('מתקין תעודת שרת...');await rpc(B.putCa);
 log('מגדיר חיבור לשרת...');await rpc(B.mqtt);
 log('מגדיר שרת זמן...');await rpc(B.sntp[0]);
}
const SKIP_LABEL='דלג על ה-Wi-Fi לעת עתה — שלח רק הגדרות שרת';
// The skip offer lives in #actions, which every go-press clears — re-offer it
// after any verdict that leaves the user on the Wi-Fi step.
function offerSkip(){if(STAGE==='wifi'&&!PROVISIONED&&DEVIP)actionBtn(SKIP_LABEL,skipWifi,true)}
const isHotspot=(ip)=>ip&&(ip===DEVIP||ip==='192.168.33.1');
async function rpc(body){await fetch('http://'+IP+'/rpc',{method:'POST',mode:'no-cors',cache:'no-store',body,signal:AbortSignal.timeout(10000)})}
async function waitBack(){log('ממתין שהמכשיר יופעל מחדש (כ-15 שניות)...');await sleep(4000);const until=Date.now()+180000;while(Date.now()<until){if(await ping(IP,2500))return true;await sleep(1000)}return false}
async function serverCheck(seconds){log('בודק מול השרת אם המכשיר התחבר...');const until=Date.now()+seconds*1000;while(Date.now()<until){try{const r=await(await fetch(STATUS_URL+'&who=1',{cache:'no-store'})).json();if(r.connected&&r.mac_ok){SERVER_DEV=r.device||null;SERVER_MODEL=r.model_name||'';return 'ok'}if(r.connected&&!r.mac_ok)return 'wrong';}catch(e){}await sleep(4000)}return 'no'}
function actionBtn(txt,fn,alt){const b=document.createElement('button');b.textContent=txt;if(alt)b.className='alt';b.onclick=()=>{$('actions').innerHTML='';fn()};$('actions').appendChild(b)}
// Router check: the router must not be powered THROUGH a Shelly channel — a real
// install had the Wi-Fi router on a channel, and every off-command cut the house's
// internet and dropped the device from the server. Only channels that are already
// ON are cycled (flipping an off channel could power someone's boiler), and only
// with the device-local toggle_after timer, which restores power even if Wi-Fi
// dies mid-test.
async function quickConnected(){try{const r=await(await fetch(STATUS_URL,{cache:'no-store'})).json();return !!r.connected}catch(e){return false}}
function offerRouterCheck(){ROUTER_OFFERED=true;actionBtn('בדיקה: האם הנתב מחובר דרך המכשיר? (מומלץ)',routerCheck,true);offerSticker()}
// Sticker for the unit at the end of the install: the server-rendered sticker page
// (logo, size controls — see stickerHtml) with this unit's details filled into its
// placeholders. Page code is a template literal: no backslashes and no "$" + "{" in
// here (see the invariant test).
function offerSticker(){actionBtn('הדפס מדבקה למכשיר (MAC)',printSticker,true)}
function printSticker(){
 const mac=parseMac($('mac').value).toUpperCase();
 const mm=(SERVER_MODEL||MODEL_NAMES[knownModel()]||'').match(/ ([1-9])(PM)?( Mini)?$/);
 const model=!mm?'זימנא':mm[1]==='1'?'זימנא ערוץ אחד':'זימנא '+mm[1]+' ערוצים';
 const date=new Date().toLocaleDateString('he-IL');
 const who=SERVER_DEV?'מזהה '+SERVER_DEV.id+(SERVER_DEV.name?' · '+SERVER_DEV.name:''):'';
 const w=window.open('','_blank','width=560,height=560');
 if(!w){log('הדפדפן חסם את חלון המדבקה — אפשרו חלונות קופצים לדף הזה ולחצו שוב.','warn');reofferDone();return}
 const html=STICKER_TPL.split('__MAC__').join(esc(mac)).split('__MODEL__').join(esc(model)).split('__DATE__').join(esc(date)).split('__WHO__').join(esc(who));
 w.document.write(html);w.document.close();
 reofferDone();
}
function reofferDone(){if(ROUTER_OFFERED)offerRouterCheck();else offerSticker()}
// After the verified connection: current firmware → the hotspot is locked and
// renamed right now; older firmware → the update is offered first (old releases
// refuse the name), and the rename follows the last step. Server actions ride the
// file's own token (fw=1 / fwupdate=1 / harden=1).
async function srvAction(q){const u=STATUS_URL?STATUS_URL+'&'+q:PREPARE_URL+'&mac='+parseMac($('mac').value)+'&'+q;const res=await fetch(u,{cache:'no-store',signal:AbortSignal.timeout(40000)});return await res.json()}
async function afterSuccess(){
 let o=null;try{o=await srvAction('fw=1')}catch(e){}
 if(o&&o.next){
  log('גרסת הקושחה במכשיר: '+(o.fw||'?')+' — זמינה גרסה '+o.next+'. בגרסה ישנה רשת המכשיר לא מקבלת את השם החדש; מומלץ לעדכן עכשיו.','warn');
  actionBtn('עדכן גרסה ל-'+o.next+' (כ-2 דקות לכל שלב)',updateFw,false);
  return}
 await hardenNow();
}
async function hardenNow(){
 log('מגדיר את רשת המכשיר (שם וסיסמה)...');
 let h=null;try{h=await srvAction('harden=1')}catch(e){}
 if(!h||h.locked===null){log('לא הצלחנו להגדיר את רשת המכשיר כרגע — השרת ישלים זאת מעצמו בחיבור הבא.','warn');return}
 if(h.enabled===false)log('רשת המכשיר כבויה — השם והסיסמה נשמרו למקרה שתופעל.','ok');
 else if(h.renamed)log('רשת המכשיר: '+h.ssid+' — נעולה; הסיסמה מופיעה בקובץ ההתקנה. (אם הטלפון היה מחובר לרשת המכשיר — התחברו מחדש לשם החדש.)','ok');
 else if(h.locked)log('רשת המכשיר נעולה בסיסמה; השם '+h.ssid+' נשאר — הקושחה הזו לא מקבלת שינוי שם.','warn');
 else if(h.restart_required)log('השם והסיסמה נשמרו במכשיר וייכנסו לתוקף באתחול הבא שלו.','ok');
 else log('רשת המכשיר עדיין פתוחה — השרת ינסה שוב בחיבור הבא.','warn');
}
async function updateFw(){
 for(let step=0;step<3;step++){
  let s=null;try{s=await srvAction('fwupdate=1')}catch(e){}
  if(!s||!s.started){log(s&&s.blocked_he?s.blocked_he:(s&&!s.next?'המכשיר כבר בגרסה העדכנית ('+(s.fw||'')+').':'העדכון לא התחיל — נסו שוב בעוד רגע.'),s&&!s.next?'ok':'warn');break}
  log('מעדכן קושחה '+(s.fw||'?')+' ← '+s.next+' — המכשיר מוריד ומאתחל (עד כ-4 דקות)...');
  const from=s.fw;const until=Date.now()+240000;let back=null;
  while(Date.now()<until){await sleep(10000);try{const o=await srvAction('fw=1');if(o.fw&&o.fw!==from){back=o;break}}catch(e){}}
  if(!back){log('המכשיר עדיין לא חזר מהעדכון — אפשר להמשיך; השרת ישלים את העדכון בלילה.','warn');reofferDone();return}
  log('המכשיר חזר בגרסה '+back.fw+'.','ok');
  if(!back.next)break;
 }
 await hardenNow();
 reofferDone();
}
async function routerCheck(){
 log('בודק אילו ערוצים דולקים...');
 let ch=null;
 try{const r=await(await fetch(STATUS_URL+'&channels=1',{cache:'no-store'})).json();if(r.connected)ch=r.channels||[]}catch(e){}
 if(ch===null){verdict('אין חיבור לשרת כרגע — לא ניתן לבדוק. נסו שוב בעוד רגע.','warn');offerRouterCheck();return}
 const on=ch.filter(c=>c.on);
 if(!on.length){verdict('אין כרגע ערוצים דולקים — הבדיקה מכבה לרגע רק ערוצים דולקים. הדליקו את הערוצים שבשימוש ולחצו שוב.','warn');offerRouterCheck();return}
 for(const c of on){
  log('מכבה את ערוץ '+c.relay_no+' ל-4 שניות...');
  try{await rpc(JSON.stringify({id:9000+c.relay_no,method:'Switch.Set',params:{id:c.relay_no-1,on:false,toggle_after:4}}))}
  catch(e){verdict('לא ניתן להגיע למכשיר ברשת המקומית — ודאו שהטלפון על אותו Wi-Fi ונסו שוב.','warn');offerRouterCheck();return}
  await sleep(7000);
  if(!(await quickConnected())){
   log('החיבור נפל אחרי כיבוי ערוץ '+c.relay_no+' — ממתין שהרשת תחזור (עד 3 דקות)...','warn');
   const until=Date.now()+180000;let back=false;
   while(Date.now()<until){await sleep(5000);if(await quickConnected()){back=true;break}}
   verdict('נמצא: הנתב (ראוטר) מקבל חשמל דרך ערוץ '+c.relay_no+'! חברו את הנתב לחשמל ישיר (לא דרך המכשיר) — אחרת כל כיבוי של הערוץ ינתק את הבית מהאינטרנט ואת המכשיר מהשרת.'+(back?'':'<br>הרשת עדיין לא חזרה — בדקו שהנתב נדלק.'),'bad');
   ROUTER_OFFERED=false;offerSticker();return}
  log('ערוץ '+c.relay_no+' תקין — הנתב לא שם.','ok');
 }
 verdict('מצוין — הנתב אינו מחובר דרך אף ערוץ דולק ('+on.map(c=>c.relay_no).join(', ')+'). המכשיר מוכן.','ok');
 ROUTER_OFFERED=false;offerSticker();
}
let finTries=0;
async function finish(){
 // Retries watch longer: a real first connect took ~4 minutes end to end.
 const r=await serverCheck(finTries===0?90:240);
 if(r==='ok'){verdict('הצליח! המכשיר מחובר לשרת. אפשר לחזור למסך הניהול וללחוץ "בדוק חיבור".','ok');offerRouterCheck();await afterSuccess();return}
 if(r==='wrong'){verdict('מכשיר אחר התחבר עם ההגדרות האלה — כנראה הוזנה כתובת IP של Shelly אחר. בדקו את הכתובת והריצו שוב.','bad');return}
 // First miss is usually just a slow first connect (reboot + clock sync + TLS
 // can exceed the 90s window — seen on a real 4PM install). Encourage a retry
 // before unloading the filtered-line suspicion.
 finTries++;
 const diag=await deviceDiag();
 if(diag&&diag.reached&&!diag.clockOk){
  verdict('המכשיר לא מתחבר כי השעון שלו לא מסונכרן — קו האינטרנט חוסם שרתי זמן (אופייני לקו מסונן), והמכשיר דוחה את תעודת השרת. אפשרויות: לפתוח NTP (UDP 123) אצל ספק הסינון, או להמשיך בחיבור מוצפן ללא אימות תעודה.','warn');
  actionBtn('המשך בחיבור מוצפן ללא אימות תעודה',noVerifyAndCheck);
  if(sntpIdx<B.sntp.length-1)actionBtn('נסה שרת זמן אחר',async()=>{sntpIdx++;log('מגדיר שרת זמן חלופי ומאתחל...');await rpc(B.sntp[sntpIdx]);await rpc(B.reboot).catch(()=>{});await waitBack();await finish()},true);
  return}
 if(finTries<2){
  verdict('המכשיר עדיין לא התחבר — וזה קורה: חיבור ראשון לוקח לפעמים עד כ-4 דקות (המכשיר מסנכרן שעון ומתחבר מוצפן). לחצו "בדוק שוב מול השרת" — הבדיקה הבאה תמתין עד 4 דקות. אם הטלפון עדיין על רשת המכשיר (Shelly... או Zimna...) — חזרו קודם ל-Wi-Fi רגיל.','warn');
  actionBtn('בדוק שוב מול השרת (עד 4 דקות)',async()=>{await finish()},true);
  return}
 verdict('המכשיר עדיין לא התחבר לשרת. אם הטלפון עדיין על רשת המכשיר (Shelly... או Zimna...) — חזרו ל-Wi-Fi רגיל ולחצו "בדוק שוב" (הבדיקה מול השרת דורשת אינטרנט).<br><br><b>הבית על קו אינטרנט מסונן (נטפרי / אתרוג / רימון)?</b> המכשיר מתחבר לשרת בכתובת <span dir="ltr">'+BROKER+'</span>, שרוב הסינונים מעבירים — אבל יש קווים שחוסמים גם אותה. בדיקה: העבירו זמנית את ה-Wi-Fi של המכשיר לנקודה חמה של טלפון — אם התחבר מיד, זו הסיבה. הפתרון: לבקש מספק הסינון להחריג את הכתובת הזו (וגם את kosher-teltech.com), ואז המכשיר יתחבר מעצמו.<br><br>בדיקה מלאה ממחשב Windows על אותו קו — הדביקו שורה אחת ב-PowerShell (בודקת פורט + יירוט הצפנה ומדפיסה פסק דין):<br><code dir="ltr" style="display:block;background:#efe9df;border-radius:8px;padding:6px 8px;margin-top:4px;text-align:left">irm https://kosher-teltech.com/linecheck.ps1 | iex</code>','warn');
 actionBtn('בדוק שוב מול השרת',async()=>{await finish()},true);
 if(sntpIdx<B.sntp.length-1){actionBtn('נסה שרת זמן אחר (בעיית שעון נפוצה)',async()=>{sntpIdx++;log('מגדיר שרת זמן חלופי ומאתחל...');await rpc(B.sntp[sntpIdx]);await rpc(B.reboot).catch(()=>{});await waitBack();await finish()},true)}
 actionBtn('נסה חיבור ללא אימות תעודה (עדיין מוצפן)',noVerifyAndCheck,true);
}
$('go').onclick=async()=>{
 $('go').disabled=true;$('progress').classList.remove('hidden');$('log').innerHTML='';$('verdict').innerHTML='';$('actions').innerHTML='';
 try{
  if(STAGE==='detect'){await stageDetect()}
  else if(STAGE==='wifi'){await stageWifi()}
  else if(STAGE==='complete'){await stageComplete()}
  else if(STAGE==='mint'){await tryMint()}
  else if(STAGE==='done'){/* nothing left */}
  else {await stageInstall()}
 }
 finally{$('go').disabled=false}
};
// Stage 1: identify the device only. No server, no Wi-Fi questions yet.
async function stageDetect(){
 let mac=parseMac($('mac').value);
 if(mac.length!==12){
  const manual0=$('ip').value.trim();
  log('מחפש את המכשיר ברשת...');
  // Three rounds, 3 s apart: right after joining the device hotspot (no internet)
  // Android keeps routing over cellular for a few seconds, so the first socket
  // to 192.168.33.1 dies even though the device is right there.
  // The manual-code fold opens after the FIRST miss, so a helper who is not on
  // the hotspot at all can type the network name while the retries run on.
  const addrs=manual0?[manual0,'192.168.33.1']:['192.168.33.1'];
  for(let round=0;round<3&&mac.length!==12;round++){
   if(round){log('עדיין מחפש... ('+(round+1)+'/3) — אפשר בינתיים להקליד את שם הרשת בשדה שנפתח למעלה','warn');await sleep(3000)}
   for(const c of addrs){
    const m=await wsMac(c);
    if(m){mac=m;$('mac').value=m;DEVIP=c;break}
   }
   // Not on the hotspot (no typed address either): the unit may be on the home
   // LAN by cable — sweep its .local names once before the hotspot retries.
   if(mac.length!==12&&round===0&&!manual0){
    // Android Chrome has no mDNS resolver — .local names never resolve there, so
    // the sweep is pointless; open the IP field at once instead of after 5 s.
    if(ANDROID){
     $('macFold').open=true;$('ip').classList.remove('hidden');
     log('בטלפון אנדרואיד הדפדפן לא מוצא מכשירים לפי שם ברשת הביתית — אם המכשיר מחובר בכבל, הקלידו את כתובת ה-IP שלו מרשימת המכשירים בנתב (או השתמשו במחשב / אייפון)','warn');
    } else {
     const hit=await lanSweep();
     if(hit){mac=hit.mac;$('mac').value=mac;DEVIP=hit.host;log('המכשיר נמצא ברשת הביתית ✓ ('+hit.host+')','ok');break}
    }
   }
   if(mac.length!==12){$('macFold').open=true;mac=parseMac($('mac').value)} // typed meanwhile?
  }
 }
 if(mac.length!==12){
  $('macFold').open=true;
  $('ip').classList.remove('hidden'); // a cabled unit's address from the router list is the other way in
  // Tell apart "nothing at that address" from "answers HTTP but not the WebSocket
  // RPC" — the second means the unit is there and only the readable channel
  // failed, so typing the code is the whole fix. Probe the address actually tried.
  const probe=$('ip').value.trim()||'192.168.33.1';
  const httpOk=await ping(probe);
  log(httpOk?'המכשיר עונה בכתובת '+probe+' אבל לא פתח ערוץ WebSocket':'אין תשובה כלל בכתובת '+probe,'warn');
  verdict(httpOk
   ?'המכשיר נמצא אך לא ניתן לקרוא ממנו את הקוד. הקלידו את הקוד ידנית בשדה שנפתח למעלה (האותיות והספרות שאחרי המקף בשם הרשת Shelly...) ולחצו שוב.'
   :$('ip').value.trim()
    ?'הכתובת '+probe+' לא עונה. בדקו אותה ברשימת המכשירים של הנתב, ודאו שהטלפון על אותה רשת — או הקלידו את שם הרשת שהמכשיר משדר בשדה שנפתח למעלה.'
    :'לא נמצא מכשיר — לא ברשת שהוא משדר ולא ברשת הביתית. בהתקנה ב-Wi-Fi: ודאו שהטלפון מחובר לרשת שהמכשיר משדר (Shelly... או Zimna...) ולחצו שוב. בהתקנה בכבל: ודאו שהמחשב/הטלפון על אותה רשת כמו המכשיר, או הקלידו למעלה את שמו (ShellyPro...) או את כתובת ה-IP שלו מרשימת המכשירים בנתב.','warn');
  return}
 // Pre-provisioned unit (configured for our broker in advance, e.g. at the
 // seller's desk): the on-site visit collapses to Wi-Fi-only — one network,
 // no internet, no credential minting.
 if(DEVIP&&BROKER){
  const cfg=await wsRpc(DEVIP,'MQTT.GetConfig');
  if(cfg&&cfg.enable&&cfg.server===BROKER)PROVISIONED=true;
 }
 if(!MODEL)MODEL=parseModel($('mac').value);
 if(DEVIP)await identify(DEVIP,mac);
 $('foundMac').textContent=mac+(MODEL?' ('+MODEL+')':'')+(INFO_BY_MAC[mac]&&INFO_BY_MAC[mac].fw?' · קושחה '+INFO_BY_MAC[mac].fw:'')+(PROVISIONED?' · מוגדר מראש לשרת ✓':'');
 $('foundBox').classList.remove('hidden');
 // On the device's network: Wi-Fi comes FIRST — it's a local setting needing no
 // internet, and once the device joins the home LAN, everything else (creds,
 // config, verification) runs from the home network. One hop each way, ending
 // on the user's own network — no coming back to the hotspot.
 if(DEVIP){
  $('wifiBlock').classList.remove('hidden');
  scanNetworks(DEVIP); // fills the picker while the user reads the verdict
  $('go').textContent=PROVISIONED?'חבר ל-Wi-Fi ›':'חבר לרשת הביתית (שלב 2 מתוך 3) ›';
  verdict(PROVISIONED
   ?'המכשיר מוגדר מראש לשרת ✓ — מלאו את פרטי ה-Wi-Fi הביתי ולחצו. זה השלב היחיד.'
   :'שלב 1 מתוך 3 הושלם — המכשיר זוהה ✓. מלאו את פרטי ה-Wi-Fi הביתי ולחצו "חבר לרשת הביתית" (מקומי, בלי אינטרנט).','ok');
  STAGE='wifi';
  offerSkip();
  return}
 // Typed-MAC path (phone is NOT on the device's network): mint now, then a
 // single hop to the device network sends everything at once.
 await tryMint();
}
// Skip Wi-Fi (on the device's hotspot): write the server credentials, the
// certificate and the time server to the device NOW, without any network. The
// device keeps working as a plain Shelly and connects to the server by itself
// the moment it gets a network — by cable, from its own page (192.168.33.1),
// the Shelly app, or this installer again. Nothing on the device expires; only
// the installer file does.
// Credentials are minted over the internet, which the phone usually does NOT
// have while on the hotspot: the first press tries anyway (some phones route
// through mobile data), and otherwise walks the user through one hop — mint on
// a network with internet, come back, press again.
async function skipWifi(){
 $('go').disabled=true;$('progress').classList.remove('hidden');
 try{
  const mac=parseMac($('mac').value);
  if(!(B&&mac===UID)){
   if(!(await mintCreds())){
    verdict('ליצירת פרטי החיבור צריך אינטרנט. חברו את הטלפון לרשת עם אינטרנט (Wi-Fi ביתי או נתונים סלולריים), לחצו "צור פרטי חיבור", ואז חזרו לרשת המכשיר (Shelly...) ולחצו שוב "דלג".','warn');
    actionBtn('צור פרטי חיבור (כשיש אינטרנט)',async()=>{
     if(await mintCreds()){verdict('פרטי החיבור מוכנים ✓. חזרו לרשת המכשיר (Shelly...) ולחצו "דלג על ה-Wi-Fi".','ok')}
     actionBtn('צור פרטי חיבור (כשיש אינטרנט)',async()=>{await skipWifi()},true);offerSkip()},true);
    offerSkip();return}
  }
  IP=DEVIP;
  if(!(await ping(IP))){verdict('המכשיר לא נמצא — ודאו שהטלפון על רשת המכשיר (Shelly...) ולחצו שוב "דלג".','warn');offerSkip();return}
  await sendServerConfig();
  log('מאתחל את המכשיר...');await rpc(B.reboot).catch(()=>{});
  // Stay on the Wi-Fi step: the fields keep working, so a password that turns
  // up a minute later can still be sent from here.
  $('go').textContent='חבר לרשת הביתית (אופציונלי) ›';
  verdict('הגדרות השרת נשמרו במכשיר ✓ (בלי Wi-Fi). ההתקנה תושלם מעצמה ברגע שלמכשיר תהיה רשת: חברו כבל רשת, או הגדירו Wi-Fi כאן למטה (אפשר גם עכשיו), או מדף המכשיר (http://192.168.33.1 כשהטלפון על הרשת שלו) או מאפליקציית Shelly. עד אז הוא פועל כ-Shelly רגיל, והחיבור לשרת לא פג תוקף. אפשר לסגור.','ok');
 }catch(e){verdict('שגיאה בשליחה: '+e.message+' — ודאו שנשארתם על רשת המכשיר ונסו שוב.','bad');offerSkip()}
 finally{$('go').disabled=false}
}
// Mint broker credentials for the current MAC. Returns true when creds are in
// hand; on failure prints a stage-appropriate message and returns false.
async function mintCreds(){
 const mac=parseMac($('mac').value);
 if(B&&mac===UID)return true;
 log('יוצר פרטי חיבור בשרת (דרך האינטרנט)...');
 // Right after hopping back from the device hotspot the phone needs a few
 // seconds to re-establish routes — retry quietly before complaining.
 let r=null;
 for(let i=0;i<4&&!r;i++){
  if(i)await sleep(3000);
  try{r=await fetch(PREPARE_URL+'&mac='+mac,{cache:'no-store'})}catch(e){r=null}
 }
 if(!r){verdict('אין חיבור לשרת. אם הרגע עברתם רשת — המתינו כמה שניות ולחצו שוב; אחרת ודאו שהטלפון על Wi-Fi עם אינטרנט (או הפעילו גלישה).','warn');return false}
 if(!r.ok){
  const e=await r.json().catch(()=>null);
  verdict('השרת לא אישר את הבקשה: '+((e&&e.error&&e.error.message)||('שגיאה '+r.status))+'. אם הקובץ ישן, בוטל, או שהמכשיר כבר רשום ללקוח — פנו למנהל המערכת לקובץ חדש.','bad');
  return false}
 const j=await r.json();UID=j.mac;B=j.bodies;STATUS_URL=j.status_url;$('uid').textContent=UID;
 log('פרטי חיבור נוצרו ✓','ok');
 return true;
}
// Typed-MAC path only (phone not on the device network): mint, then one hop.
async function tryMint(){
 const mac=parseMac($('mac').value);
 if(mac.length!==12){STAGE='detect';$('go').textContent='התחל התקנה';verdict('קוד המכשיר התרוקן — לחצו שוב לזיהוי מחדש.','warn');return}
 STAGE='mint';$('go').textContent='צור פרטי חיבור ›';
 if(!(await mintCreds()))return;
 $('wifiBlock').classList.remove('hidden');
 $('go').textContent='שלח הגדרות למכשיר ›';
 STAGE='install';
 verdict('פרטי החיבור מוכנים ✓. מלאו את פרטי ה-Wi-Fi הביתי, עברו לרשת שהמכשיר משדר (Shelly... או Zimna...) ולחצו "שלח הגדרות למכשיר" — מעבר אחד ויחיד.','ok');
}
// Stage 'wifi' (on the device network): the Wi-Fi join, verified.
async function stageWifi(){
 const typed=$('wifiSsid').value, wifiPass=$('wifiPass').value;
 if(!typed.trim()){
  const st=await wsRpc(DEVIP,'Wifi.GetStatus');
  if(st&&st.status==='got ip'&&st.sta_ip){STA_IP=st.sta_ip;afterWifi('');return}
  // Pro models take a network cable — a cabled device needs no Wi-Fi at all.
  const eth=await wsRpc(DEVIP,'Eth.GetStatus');
  if(eth&&eth.ip){STA_IP=eth.ip;log('המכשיר מחובר בכבל רשת ✓ (כתובת '+eth.ip+')','ok');afterWifi('');return}
  verdict('הזינו את שם רשת ה-Wi-Fi הביתית והסיסמה (או בחרו מהרשימה) — או חברו למכשיר כבל רשת מהנתב, המתינו רגע ולחצו שוב בלי למלא כלום.','warn');offerSkip();return}
 IP=DEVIP;
 log('בודק את שם הרשת מול סריקת המכשיר...');
 const r=await resolveSsid(DEVIP,typed);
 if(r.seen===false){
  // Not a hard stop: a hidden network never shows in a scan, and a single scan
  // can miss a busy channel. The typed name goes verbatim on request.
  verdict(wifiFailText(r.ssid,r,null),'warn');
  actionBtn('שלח בכל זאת את "'+typed+'"',async()=>{$('go').disabled=true;try{await sendWifi(typed,wifiPass,{ssid:typed,seen:null,list:[]})}finally{$('go').disabled=false}},true);
  offerSkip();return}
 await sendWifi(r.ssid,wifiPass,r);
}
// Send the station config and VERIFY the join — a wrong password surfaces here,
// while fixing it is a keystroke away.
async function sendWifi(ssid,wifiPass,r){
 const sig=netRssi(ssid);
 if(sig!==null&&sig<WEAK_RSSI)log('שימו לב: המכשיר קולט את הרשת "'+ssid+'" חלש ('+sig+' dBm). ההתקנה עלולה להיות איטית או להיכשל — מומלץ לקרב את המכשיר לנתב או לחבר כבל רשת.','warn');
 log('שולח את פרטי הרשת "'+ssid+'" למכשיר...');
 try{await rpc(JSON.stringify({id:8001,method:'Wifi.SetConfig',params:{config:{sta:{ssid:ssid,pass:wifiPass,enable:true}}}}))}
 catch(e){verdict('שגיאה בשליחה — ודאו שהטלפון עדיין על רשת המכשיר (Shelly... או Zimna...) ונסו שוב.','bad');offerSkip();return}
 log('ממתין שהמכשיר יתחבר לרשת...');
 let st=null;
 for(let i=0;i<15;i++){await sleep(2000);st=await wsRpc(DEVIP,'Wifi.GetStatus');if(st&&st.status==='got ip'&&st.sta_ip)break}
 if(!(st&&st.status==='got ip'&&st.sta_ip)){
  verdict(wifiFailText(ssid,r,st),'warn');offerSkip();
  return}
 STA_IP=st.sta_ip;
 afterWifi(ssid);
}
function afterWifi(ssid){
 log('המכשיר מחובר לרשת הביתית ✓ (כתובת '+STA_IP+')','ok');
 // Even a seemingly-provisioned unit goes through the completion stage — its
 // stored config may carry dead credentials (looks identical on-device), so
 // "done" is declared only after the server confirms a live connection.
 STAGE='complete';$('go').textContent='השלם התקנה (שלב 3 מתוך 3) ›';
 verdict((PROVISIONED
  ?'שלב 2 מתוך 3 הושלם — המכשיר מוגדר מראש, ונוודא מול השרת שהוא באמת מתחבר. '
  :'שלב 2 מתוך 3 הושלם — המכשיר על הרשת הביתית ✓. <b>ההתקנה עוד לא הסתיימה:</b> ')
  +'חברו את הטלפון ל-Wi-Fi הביתי ולחצו "השלם התקנה".','warn');
}
// Stage 'complete' (on the home network — phone and device now share a LAN):
// mint creds, reach the device at its home address, send server config, verify.
async function stageComplete(){
 // Provisioned unit: trust, but verify — poll the server for a live connection.
 // A stale config (wiped credentials) fails here and falls through to a full
 // re-provision instead of a false "done".
 if(PROVISIONED&&PREPARE_URL){
  log('בודק מול השרת אם המכשיר מתחבר עם ההגדרות הקיימות... (עד כשתי דקות)');
  const mac=parseMac($('mac').value);
  let ok=false;
  for(let i=0;i<12;i++){
   try{const r=await(await fetch(PREPARE_URL+'&mac='+mac+'&check=1&who=1',{cache:'no-store',signal:AbortSignal.timeout(6000)})).json();if(r.connected&&r.mac_ok){SERVER_DEV=r.device||null;SERVER_MODEL=r.model_name||'';ok=true;break}}
   catch(e){log('אין אינטרנט כרגע — ודאו שהטלפון על ה-Wi-Fi הביתי...','warn')}
   if(i%4===3)log('עדיין בודק... ('+(i+1)+'/12)','warn');
   await sleep(5000);
  }
  if(ok){verdict('סיימתם! המכשיר מחובר לשרת. אפשר לשייך אותו ללקוח במסך הניהול.','ok');STAGE='done';$('go').textContent='סיום';offerSticker();await afterSuccess();return}
  log('המכשיר לא מצליח להתחבר עם ההגדרות הקיימות — מגדיר אותו מחדש...','warn');
  PROVISIONED=false;
 }
 if(PREPARE_URL&&!(B&&parseMac($('mac').value)===UID)){if(!(await mintCreds()))return}
 const manual=$('ip').value.trim();
 const candidates=[...new Set([manual,STA_IP,DEVIP].filter(Boolean))]
  .concat(mdnsNames(UID));
 IP='';
 // A unit fresh on the home network can be slow to answer (a reset Pro 2 on a weak
 // signal took over 4 s per call, and a reconnecting one answers nothing for a
 // while): keep trying for a minute, the known address first every round, with a
 // longer timeout — not one 4-second shot followed by a .local walk that cannot
 // succeed on a phone.
 const deadline=Date.now()+60000;let round=0;
 while(!IP&&Date.now()<deadline){
  const list=round===0?candidates:candidates.slice(0,2);
  for(const c of list){if(round===0)log('מחפש את המכשיר בכתובת '+c+'...');if(await ping(c,6000)){IP=c;break}}
  if(!IP){round++;if(round===1)log('עדיין מחפש — מכשיר שזה עתה התחבר לרשת עונה לפעמים רק אחרי כמה שניות...','warn');await sleep(2000)}
 }
 if(!IP){
  $('ip').classList.remove('hidden');
  verdict('המכשיר לא נמצא ברשת הזו. ודאו שהטלפון על אותו Wi-Fi ביתי שאליו חיברתם את המכשיר ולחצו שוב — או הזינו את כתובת ה-IP שלו ('+(STA_IP||'מהנתב')+') בשדה שנפתח למעלה.','warn');
  return}
 log('המכשיר נמצא ('+IP+'). שולח הגדרות שרת...','ok');
 let up=false;
 try{
  await sendServerConfig();
  up=await upgradeFirst();
  if(up===false){log('מאתחל את המכשיר...');await rpc(B.reboot).catch(()=>{})}
 }catch(e){verdict('שגיאה בשליחת ההגדרות: '+e.message+' — ודאו שנשארתם על אותו Wi-Fi ונסו שוב.','bad');return}
 if(up==='late'){await finish();return}
 if(up===false&&!(await waitBack())){verdict('המכשיר לא חזר אחרי האתחול — המתינו חצי דקה ולחצו "בדוק מול השרת".','warn');actionBtn('בדוק מול השרת',async()=>{await finish()});return}
 log('המכשיר חזר לרשת.','ok');
 if(!(await ensureClock())){
  verdict('המכשיר לא מקבל שעה מאף שרת זמן — קו האינטרנט כאן חוסם NTP (אופייני לקו מסונן). בלי שעה המכשיר דוחה את תעודת השרת ולא יתחבר. אפשרויות: לבקש מספק הסינון לפתוח NTP (UDP 123), או להמשיך בחיבור מוצפן ללא אימות תעודה.','warn');
  actionBtn('המשך בחיבור מוצפן ללא אימות תעודה',noVerifyAndCheck);
  actionBtn('בדוק מול השרת בכל זאת',async()=>{await finish()},true);
  return}
 await finish();
}
// Stage 2: mint credentials (internet) + send everything to the device (local).
async function stageInstall(){
 // Wi-Fi-only path for a pre-provisioned unit: everything is local, offline.
 if(PROVISIONED){
  const typed=$('wifiSsid').value, wifiPass=$('wifiPass').value;
  if(!typed.trim()){verdict('הזינו את שם רשת ה-Wi-Fi הביתית והסיסמה ולחצו שוב.','warn');return}
  IP=(DEVIP&&await ping(DEVIP))?DEVIP:(await ping('192.168.33.1')?'192.168.33.1':'');
  if(!IP){verdict('המכשיר לא נמצא — ודאו שהטלפון על הרשת שהמכשיר משדר (Shelly... או Zimna...) ולחצו שוב.','warn');return}
  const ssid=isHotspot(IP)?(await resolveSsid(IP,typed)).ssid:typed.trim();
  try{
   log('שולח את פרטי ה-Wi-Fi למכשיר...');
   await rpc(JSON.stringify({id:8001,method:'Wifi.SetConfig',params:{config:{sta:{ssid:ssid,pass:wifiPass,enable:true}}}}));
   log('מאתחל את המכשיר...');
   await rpc(JSON.stringify({id:8002,method:'Shelly.Reboot'})).catch(()=>{});
  }catch(e){verdict('שגיאה בשליחה: '+e.message+' — ודאו שנשארתם על רשת המכשיר ונסו שוב.','bad');return}
  verdict('נשלח ✓. המכשיר יתחבר לרשת '+esc(ssid)+' ולשרת בתוך כדקה — אין צורך בשום דבר נוסף כאן. אפשר לוודא במסך הניהול ("בדוק חיבור").','ok');
  return}
 // Credentials are minted before this stage; if they're somehow missing
 // (stale state), fall back to the mint step instead of failing mid-send.
 if(PREPARE_URL&&!(B&&parseMac($('mac').value)===UID)){await tryMint();return}
 const manual=$('ip').value.trim();
 // Per-device file on the hotspot (the documented path) never learns the model:
 // the hotspot address goes before the model walk then, and right after the one
 // known name otherwise — .local misses cost ~4 s each.
 const names=mdnsNames(UID);
 const candidates=manual?[manual]:(knownModel()?[names[0],'192.168.33.1'].concat(names.slice(1)):['192.168.33.1'].concat(names));
 IP='';
 for(const c of candidates){log('מחפש את המכשיר בכתובת '+c+'...');if(await ping(c)){IP=c;break}}
 if(!IP){
  // In the no-data flow this is the expected midpoint: creds were just minted on
  // the internet network, and the device is a network hop away. Say that, not
  // "not found" — a real install read the generic message as a failure.
  if(PREPARE_URL&&B){
   $('ip').classList.remove('hidden');
   verdict('פרטי החיבור נוצרו ונשמרו ✓. עכשיו חברו את הטלפון לרשת שהמכשיר משדר (Shelly... או Zimna...) ולחצו שוב על "שלח הגדרות למכשיר" — זו הלחיצה האחרונה. (כבר על רשת המכשיר ועדיין לא נמצא? הזינו את כתובת ה-IP שלו בשדה שנפתח למעלה.)','ok');
   return}
  $('ip').classList.remove('hidden');
  verdict('המכשיר לא נמצא. התחברו לרשת שהמכשיר משדר (Shelly... או Zimna...) ולחצו שוב — או הזינו את כתובת ה-IP שלו (מאפליקציית Shelly או מהנתב) בשדה שנפתח למעלה.','warn');
  $('go').disabled=false;return}
 log('המכשיר נמצא ('+IP+'). שולח הגדרות...','ok');
 const typed=$('wifiSsid').value, wifiPass=$('wifiPass').value;
 const ssid=typed.trim()?(isHotspot(IP)?(await resolveSsid(IP,typed)).ssid:typed.trim()):'';
 let up=false;
 try{
  await sendServerConfig();
  // Wi-Fi last, so the server config already sits on the device even if the
  // network switch cuts this session short.
  if(ssid){log('מגדיר חיבור לרשת '+esc(ssid)+'...');await rpc(JSON.stringify({id:8001,method:'Wifi.SetConfig',params:{config:{sta:{ssid:ssid,pass:wifiPass,enable:true}}}}))}
  up=ssid?false:await upgradeFirst();
  if(up===false){log('מאתחל את המכשיר...');await rpc(B.reboot).catch(()=>{})}
 }catch(e){verdict('שגיאה בשליחת ההגדרות: '+e.message+' — ודאו שנשארתם על אותו Wi-Fi ונסו שוב.','bad');$('go').disabled=false;return}
 if(up===false&&!(await waitBack())){
  // With a Wi-Fi change this is expected: the device moved to the home network
  // and the phone may still sit on the (now stale) hotspot connection.
  if(ssid){verdict('המכשיר עבר כנראה לרשת '+esc(ssid)+'. חברו את הטלפון ל-Wi-Fi הביתי ולחצו "בדוק מול השרת".','warn');actionBtn('בדוק מול השרת',async()=>{await finish()});$('go').disabled=false;return}
  verdict('המכשיר לא חזר אחרי האתחול — בדקו חשמל וכתובת, ונסו שוב.','bad');$('go').disabled=false;return}
 log('המכשיר חזר לרשת.','ok');
 await finish();
 $('go').disabled=false;
};
// Hotspot password (services/shellyAp.js): the per-device file knows it; the
// universal file asks the server by MAC (its own token — it already mints for a
// MAC; registered customer units are refused to external files there as well).
(function(){const box=document.getElementById('apBox');if(!box)return;
 if(AP_PASS){document.getElementById('apPassTxt').textContent=AP_PASS;document.getElementById('apKnown').classList.remove('hidden');document.getElementById('apAsk').classList.add('hidden');return}
 if(!PREPARE_URL){box.classList.add('hidden');return}
 document.getElementById('apBtn').onclick=async()=>{const out=document.getElementById('apOut');const mac=parseMac(document.getElementById('apMac').value);
  if(mac.length!==12){out.style.color='#b3372f';out.textContent='הקלידו 12 תווים';return}
  out.style.color='';out.textContent='...';
  try{const res=await fetch(PREPARE_URL+'&mac='+mac+'&appass=1',{cache:'no-store',signal:AbortSignal.timeout(8000)});const r=await res.json();
   out.style.color=res.ok&&r.ap_pass?'':'#b3372f';out.textContent=res.ok&&r.ap_pass?'סיסמה: '+r.ap_pass:(r.error&&r.error.message)||r.message||'לא ניתן להציג';
  }catch(e){out.style.color='#b3372f';out.textContent='אין חיבור לשרת — ודאו אינטרנט (נתונים סלולריים) ונסו שוב'}};
})();
</script></body></html>`;
}

// A MAC that is a live customer device. Minting for it REPLACES the broker
// password that device is using, so it drops at its next reconnect — the one
// thing a leaked or mistyped installer file could break. The public prepare
// endpoint refuses outright; the admin flow needs an explicit confirm.
// A unit registered offline (assigned to a customer before it ever connected,
// first_contact_pending) has no working credentials to lose — the installer file
// is exactly how it gets its first ones, so it is not "registered" here.
// Model code (SPSW-204PE16EU …) → the mDNS prefix that unit announces, or null
// when the family is not in MDNS_PREFIXES (the page then walks every prefix).
export function mdnsPrefixForModel(code) {
  const m = /^S([NP])SW-\d?(\d\d)([PX])/.exec(String(code || '').toUpperCase());
  if (!m) return null;
  const p = `shelly${m[1] === 'P' ? 'pro' : 'plus'}${Number(m[2])}${m[3] === 'P' ? 'pm' : ''}`;
  return MDNS_PREFIXES.includes(p) ? p : null;
}

// What the installer page read off a unit over its own network: model, firmware,
// clock. Kept on the inventory row (the unit's own identity, before it ever
// reaches the broker) and in the server log — a three-channel unit that never
// completes its secure connection is still named (2026-11-07).
// Owns the validation for both installer endpoints: a bad MAC throws, values
// are cut to printable ASCII before they reach the log (query strings are
// untrusted), a model is accepted only as a model CODE, and a registered
// customer unit never gains an inventory row from a page report. A fresh
// reading wins over an older row, like the broker's own upsert.
const printable = (v, n) => String(v ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, n) || null;
export async function recordInstallerReport({ mac, model, fw, unixtime, ip }) {
  const uid = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (uid.length !== 12) throw errors.validation('כתובת MAC לא תקינה', { mac: 'invalid' });
  const m = printable(model, 40); const code = m && /^S[A-Z0-9]{2,3}-[A-Z0-9]{6,12}$/i.test(m) ? m.toUpperCase() : null;
  const v = printable(fw, 40);
  const t = Number(unixtime); const clock = Number.isFinite(t) && t > 1_700_000_000 ? 'synced' : (Number.isFinite(t) && t > 0 ? `unsynced (${t})` : 'unknown');
  console.log(`[installer] ${uid}: model=${code || m || '?'} fw=${v || '?'} clock=${clock} from ${printable(ip, 45) || '?'}`);
  if (await registeredDevice(uid)) return; // a live customer unit is not "awaiting install"
  await query(
    `INSERT INTO prepared_devices (mac, model, fw_version) VALUES (?,?,?)
     ON DUPLICATE KEY UPDATE model = COALESCE(VALUES(model), model), fw_version = COALESCE(VALUES(fw_version), fw_version)`,
    [uid, code, v],
  ).catch((e) => console.error('installer report upsert:', e.message));
}

// Units awaiting an install — prepared stock plus devices assigned offline that
// never connected. The universal installer page probes their <prefix>-<mac>.local
// names on the home LAN so a cabled unit is found without typing anything
// (there is no MAC sticker the helper can read). MACs only, no customer data:
// the same file may already mint credentials for any MAC.
export async function installCandidates() {
  const rows = await query(
    `SELECT p.mac AS uid, p.model FROM prepared_devices p WHERE p.status = 'prepared'
     UNION
     SELECT d.device_uid AS uid, p2.model FROM devices d
       LEFT JOIN prepared_devices p2 ON p2.mac = d.device_uid
       WHERE d.is_enabled = TRUE AND d.first_contact_pending = TRUE AND d.device_type = 'shelly'
     LIMIT 40`);
  return rows.filter((r) => /^[0-9a-f]{12}$/.test(String(r.uid || '')))
    .map((r) => ({ uid: r.uid, prefix: mdnsPrefixForModel(r.model) }));
}

export async function registeredDevice(uid) {
  const [row] = await query(
    `SELECT d.id, d.name, u.full_name AS user_name
     FROM devices d JOIN users u ON u.id = d.user_id
     WHERE d.device_uid = ? AND d.is_enabled = TRUE AND d.first_contact_pending = FALSE`, [uid]);
  return row || null;
}

// Validate + mint broker credentials for one device and return its RPC bodies.
// Shared by the admin onboard flow and the universal installer's prepare endpoint.
// disclose: whether the refusal may name the owner. Only the authenticated admin
// flows get that (their confirm modal shows it); the PUBLIC prepare endpoint must
// not — a file holder could otherwise map MACs to customer names.
async function mintDeviceCreds(mac, { allowRegistered = false, disclose = false } = {}) {
  const uid = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (uid.length !== 12) throw errors.validation('כתובת MAC לא תקינה — 12 תווים הקסדצימליים', { mac: 'invalid' });
  const reg = await registeredDevice(uid);
  if (reg && !allowRegistered) {
    if (!disclose) {
      throw errors.conflict('DEVICE_REGISTERED',
        `המכשיר ${uid} כבר רשום במערכת ולא ניתן להגדיר אותו מחדש מדף ההתקנה — פנו למנהל המערכת.`);
    }
    const e = errors.conflict('DEVICE_REGISTERED',
      `המכשיר ${uid} כבר רשום ללקוח ${reg.user_name} (${reg.name}). הגדרה מחדש תנתק אותו מהשרת — פנו למנהל המערכת.`);
    e.fields = { registered: { device_id: reg.id, device_name: reg.name, user_name: reg.user_name } };
    throw e;
  }
  if (!env.deviceBroker.host) {
    throw errors.validation('חיבור מכשירים מרחוק אינו מוגדר בשרת זה (DEVICE_MQTT_HOST)');
  }
  let ca;
  try {
    ca = fs.readFileSync(env.deviceBroker.caFile, 'utf8');
  } catch {
    throw errors.validation('תעודת ה-CA של המכשירים לא נמצאה בשרת (DEVICE_CA_FILE)');
  }
  const password = generatePassword();
  writeBrokerPasswdEntry(`shelly-${uid}`, mosquittoPasswdHash(password));
  ensureAclEntry(uid);
  reloadBroker();
  return { uid, bodies: rpcBodies({ uid, password, ca }) };
}

// The phone page polls this public endpoint for its verdict; the token only grants
// "is device <uid> connected to the broker" for 48h — nothing else.
const statusUrlFor = (uid, statusBase) =>
  `${statusBase}/api/v1/shelly-onboard/status?token=${jwt.sign({ p: 'shelly-onboard', uid }, env.jwtSecret, { expiresIn: '48h' })}`;

export async function onboardShelly({ mac, statusBase = '', confirm = false }) {
  const { appVersion } = await import('../config/version.js');
  const { uid, bodies } = await mintDeviceCreds(mac, { allowRegistered: confirm, disclose: true });
  const stamp = `# script version ${appVersion.commit} — generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC\n`;
  return {
    mac: uid,
    broker: `${env.deviceBroker.host}:${env.deviceBroker.port}`,
    version: appVersion.commit,
    script_ps: stamp + powershellScript(uid, bodies),
    // keep the shebang as line 1 — the stamp goes right after it
    script_sh: bashScript(uid, bodies).replace('\n', `\n${stamp}`),
    script_html: htmlPage(uid, bodies, statusUrlFor(uid, statusBase), '', `${env.deviceBroker.host}:${env.deviceBroker.port}`, {}, await apPasswordFor(uid)),
  };
}

// Universal installer: one downloadable page valid for any device — the helper types
// the MAC and the page mints that device's credentials at install time. The embedded
// token is the authorization: whoever holds the file can create broker credentials
// (not app access) until it expires or is revoked. Every file is a row in
// installer_tokens (keyed by the token's jti) so a leaked copy can be cancelled.
//   internal — our own installers: 7 days, the admin's saved Wi-Fi as a prefill.
//   external — a customer / third party: 3 days, no Wi-Fi (it would leak the
//              admin's home password to every recipient).
export const INSTALLER_AUDIENCES = { internal: { days: 7 }, external: { days: 3 } };
export async function universalInstaller({ statusBase, adminId, audience, label = '', wifiSsid = '', wifiPass = '' }) {
  if (!env.deviceBroker.host) {
    throw errors.validation('חיבור מכשירים מרחוק אינו מוגדר בשרת זה (DEVICE_MQTT_HOST)');
  }
  const aud = INSTALLER_AUDIENCES[audience];
  if (!aud) throw errors.validation('יש לבחור למי מיועד הקובץ', { audience: 'internal|external' });
  const jti = crypto.randomBytes(16).toString('hex');
  const days = aud.days;
  await query(
    `INSERT INTO installer_tokens (jti, admin_id, audience, label, expires_at)
     VALUES (?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY))`,
    [jti, adminId, audience, String(label || '').trim().slice(0, 80) || null, days]);
  const token = jwt.sign({ p: 'shelly-onboard-any', adm: adminId, jti }, env.jwtSecret, { expiresIn: `${days}d` });
  const prepareUrl = `${statusBase}/api/v1/shelly-onboard/prepare?token=${token}`;
  const wifi = audience === 'internal' ? { ssid: wifiSsid, pass: wifiPass } : {};
  return {
    script_html: htmlPage(null, null, null, prepareUrl, `${env.deviceBroker.host}:${env.deviceBroker.port}`, wifi),
    valid_days: days,
    audience,
    jti,
  };
}

// The jwt signature only proves the file came from us; the row says whether it is
// still allowed to act. Returns the row (callers bump usage after a mint).
export async function liveInstallerToken(jti) {
  if (!jti) throw errors.unauthenticated('קובץ ההתקנה ישן — יש לבקש קובץ חדש');
  const [row] = await query('SELECT * FROM installer_tokens WHERE jti = ?', [jti]);
  if (!row) throw errors.unauthenticated('קובץ ההתקנה אינו מוכר — יש לבקש קובץ חדש');
  if (row.revoked_at) throw errors.unauthenticated('קובץ ההתקנה בוטל — יש לבקש קובץ חדש');
  // Expiry judged by the database clock (UTC DATETIME vs. a host-zone Date in JS).
  const [live] = await query('SELECT 1 AS ok FROM installer_tokens WHERE id = ? AND expires_at > UTC_TIMESTAMP()', [row.id]);
  if (!live) throw errors.unauthenticated('קובץ ההתקנה פג תוקף — יש לבקש קובץ חדש');
  return row;
}

export async function listInstallerTokens() {
  return query(
    `SELECT t.id, t.jti, t.audience, t.label, t.created_at, t.expires_at, t.revoked_at,
            t.use_count, t.last_used_at, t.last_mac,
            (t.revoked_at IS NULL AND t.expires_at > UTC_TIMESTAMP()) AS is_live,
            a.name AS admin_name, r.name AS revoked_by_name
     FROM installer_tokens t
     LEFT JOIN admins a ON a.id = t.admin_id
     LEFT JOIN admins r ON r.id = t.revoked_by
     ORDER BY t.id DESC LIMIT 200`);
}

// Soft status flip, restorable while the token has not expired.
export async function setInstallerTokenRevoked(id, revoked, adminId) {
  const [row] = await query('SELECT id FROM installer_tokens WHERE id = ?', [id]);
  if (!row) throw errors.notFound();
  if (revoked) {
    await query('UPDATE installer_tokens SET revoked_at = UTC_TIMESTAMP(), revoked_by = ? WHERE id = ?', [adminId, id]);
  } else {
    const [live] = await query('SELECT 1 AS ok FROM installer_tokens WHERE id = ? AND expires_at > UTC_TIMESTAMP()', [id]);
    if (!live) throw errors.conflict('EXPIRED', 'הקובץ כבר פג תוקף — אין מה לשחזר, הנפיקו קובץ חדש');
    await query('UPDATE installer_tokens SET revoked_at = NULL, revoked_by = NULL WHERE id = ?', [id]);
  }
}

// ── Home-prep flow (superadmin, no file) ──
// The Shelly answers RPCs as plain browser GETs, so the panel hands the admin
// three ready-made 192.168.33.1 links to paste while on the device's hotspot:
// server config (interim ssl "*" — the device holds no CA yet), the admin's
// saved home Wi-Fi, and a reboot. Once the device dials in, prepStatus()
// upgrades it over MQTT to the verified user_ca.pem config.
export async function prepLinks({ mac, wifiSsid, wifiPass, confirm = false }) {
  const { uid, bodies } = await mintDeviceCreds(mac, { allowRegistered: confirm, disclose: true });
  const mqttCfg = JSON.parse(bodies.mqtt).params.config;
  mqttCfg.ssl_ca = '*';
  const base = 'http://192.168.33.1/rpc';
  return {
    mac: uid,
    links: {
      mqtt: `${base}/MQTT.SetConfig?config=${encodeURIComponent(JSON.stringify(mqttCfg))}`,
      wifi: wifiSsid
        ? `${base}/Wifi.SetConfig?config=${encodeURIComponent(JSON.stringify({ sta: { ssid: wifiSsid, pass: wifiPass || '', enable: true } }))}`
        : null,
      // Firmware 1.3.x needs the time before it accepts our certificate.
      sntp: `${base}/Sys.SetConfig?config=${encodeURIComponent(JSON.stringify({ sntp: { server: SNTP_SERVERS[0] } }))}`,
      reboot: `${base}/Shelly.Reboot`,
    },
  };
}

export async function prepStatus({ mac, adminId = null }) {
  const uid = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (uid.length !== 12) throw errors.validation('כתובת MAC לא תקינה', { mac: 'invalid' });
  const { shellyMqttRpc } = await import('../mqtt/client.js');
  const info = await shellyMqttRpc(uid, 'Shelly.GetDeviceInfo', undefined, 4000);
  if (!info || info.error) return { status: 'waiting' };
  // Typo guard: the links carry a hand-typed MAC; the device connects with them
  // regardless of its real identity. Catch the mismatch HERE, before the wrong
  // name gets registered and server RPCs address a prefix nobody listens on.
  const realMac = String(info.result?.mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (realMac && realMac !== uid) {
    return { status: 'error', message: `המכשיר שהתחבר הוא בעצם ${realMac} — הקוד שהוקלד (${uid}) שגוי. צרו קישורים מחדש עם הקוד הנכון והדביקו שוב.` };
  }
  const cfg = await shellyMqttRpc(uid, 'MQTT.GetConfig', undefined, 4000);
  if (cfg?.result?.ssl_ca === 'user_ca.pem') {
    // Fully prepared — log/refresh it in the inventory.
    await query(
      `INSERT INTO prepared_devices (mac, model, fw_version, prepared_by)
       VALUES (?,?,?,?)
       ON DUPLICATE KEY UPDATE model = VALUES(model), fw_version = VALUES(fw_version)`,
      [uid, info.result?.model || null, info.result?.ver || null, adminId ? `admin:${adminId}` : null],
    ).catch((e) => console.error('prepared_devices upsert:', e.message));
    return { status: 'ready', model: info.result?.model || null, fw: info.result?.ver || null };
  }
  // Connected on the interim no-verify config. Firmware 1.3.x refuses a
  // certificate while its clock is unset, so flipping to verification then
  // would leave the unit in an endless failed-handshake loop (2026-11-07):
  // the clock is checked first, a time server is set, and the admin is told.
  const sys = await shellyMqttRpc(uid, 'Sys.GetStatus', undefined, 4000);
  const unixtime = Number(sys?.result?.unixtime || 0);
  if (sys?.result && !(unixtime > 1_700_000_000)) {
    await shellyMqttRpc(uid, 'Sys.SetConfig', { config: { sntp: { server: SNTP_SERVERS[0] } } }, 4000).catch(() => {});
    console.warn(`[prep] ${uid}: clock unsynced (${unixtime}) — not switching to certificate verification yet`);
    return { status: 'clock', message: 'המכשיר מחובר אך השעון שלו לא מסונכרן — ללא שעה הוא ידחה את תעודת השרת. ודאו שהקו מאפשר NTP (UDP 123) ובדקו שוב בעוד דקה.' };
  }
  const ca = fs.readFileSync(env.deviceBroker.caFile, 'utf8');
  const put = await shellyMqttRpc(uid, 'Shelly.PutUserCA', { append: false, data: ca }, 8000);
  if (!put || put.error) return { status: 'error', message: 'העלאת תעודת האבטחה נכשלה — נסו שוב' };
  await shellyMqttRpc(uid, 'MQTT.SetConfig', { config: { ssl_ca: 'user_ca.pem' } }, 5000);
  await shellyMqttRpc(uid, 'Shelly.Reboot', undefined, 3000).catch(() => {});
  return { status: 'securing' };
}

// Called by the public prepare endpoint once the installer token's signature is
// verified. The jti must still be live (not revoked / expired in the DB), and a
// MAC that belongs to a registered customer device is refused — the file holder
// is not an admin.
export async function prepareDevice({ mac, statusBase, jti }) {
  const tok = await liveInstallerToken(jti);
  const { uid, bodies } = await mintDeviceCreds(mac, { allowRegistered: false, disclose: false });
  await query(
    'UPDATE installer_tokens SET use_count = use_count + 1, last_used_at = UTC_TIMESTAMP(), last_mac = ? WHERE id = ?',
    [uid, tok.id]);
  return {
    mac: uid,
    bodies: { putCa: bodies.putCa, mqtt: bodies.mqtt, noVerify: bodies.mqttNoVerify, reboot: bodies.reboot, sntp: bodies.sntp },
    status_url: statusUrlFor(uid, statusBase),
  };
}
