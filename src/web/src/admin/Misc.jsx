// Compact admin pages: monitoring, call logs, commands, schedules, settings, admins.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { adminApi, adminRole } from '../api.js';
import { Card, Button, Input, Select, SearchSelect, Badge, Modal, ErrorNote, useAsync, useInterval, DAY_NAMES, channelColorOf, ChannelDot, VERIFY_HE, VERIFY_WARN, FAIL_HE, RangeFilter, rangeStamps, RANGE_LOG, Stat, fmtUptime, FilterSelect, useSort, SortTh } from '../ui.jsx';
import { UserRound, House, Fingerprint, Plus, Trash2, Siren } from 'lucide-react';
import { startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { ProviderBalances } from './ProviderBalances.jsx';
import { Gauge, WarningLamp, niceMax } from './Gauges.jsx';


const INCIDENT_LABELS = {
  unreachable: 'מכשיר לא מגיב', unexpected_reboot: 'אתחול לא צפוי', auto_reboot: 'אתחול יזום (זיכרון נמוך)',
  high_temperature: 'חום גבוה', online_flag_healed: 'תוקן דגל מנותק', db_down: 'מסד נתונים לא מגיב',
  broker_down: 'ברוקר מנותק', server_heap: 'זיכרון שרת גבוה',
  relay_not_switching: 'ממסרים דולקים ללא צריכה', relay_hw_fault: 'חשד לתקלת חומרה', switch_errors: 'שגיאת ערוץ (קושחה)',
  reboot_changed_outputs: 'אתחול שינה ממסרים',
  fw_update: 'עדכון קושחה אוטומטי', fw_updated: 'קושחה עודכנה', fw_update_failed: 'עדכון קושחה לא הושלם', fw_update_refused: 'המכשיר דחה עדכון קושחה',
};

// Deep-health tiles fed by the server-side monitor (src/monitor/health.js).
// The devices tile is numbers-only — the full per-device detail, incident trail
// and filters live in the drill-down page (/admin/health).
function HealthSection({ h }) {
  if (!h) return null;
  const monitored = h.devices.filter((d) => !d.prod_only);
  const reachable = monitored.filter((d) => d.reachable).length;
  const n = monitored.length;
  const memMB = Math.round(h.server.heap_used / 1048576);
  const loopMs = h.server.loop_delay_ms;
  // Zone thresholds come from the limits the system already uses: memory red at
  // 512MB, loop-delay red at 100ms (see the old ok= checks); DB + reachability
  // zoned on sensible ops bands. Each last upTo = the gauge max.
  return (
    <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
      <Gauge label="מסד נתונים" value={h.db.ok ? h.db.latency_ms : 100} max={100}
        center={h.db.ok ? `${h.db.latency_ms}ms` : 'לא מגיב'}
        zones={[{ upTo: 20, c: 'good' }, { upTo: 60, c: 'warn' }, { upTo: 100, c: 'bad' }]} />
      <Stat label="שרת פעיל" value={fmtUptime(h.server.uptime_s)} ok />
      <Gauge label="זיכרון שרת" value={memMB} max={600} center={`${memMB}MB`}
        zones={[{ upTo: 256, c: 'good' }, { upTo: 512, c: 'warn' }, { upTo: 600, c: 'bad' }]} />
      <Gauge label="השהיית לולאה" value={loopMs} max={150} center={`${loopMs}ms`}
        zones={[{ upTo: 50, c: 'good' }, { upTo: 100, c: 'warn' }, { upTo: 150, c: 'bad' }]} />
      {n > 0 ? (
        <Gauge label="מכשירים מגיבים" value={reachable} max={n} center={`${reachable}/${n}`}
          zones={[{ upTo: n * 0.5, c: 'bad' }, { upTo: n * 0.9, c: 'warn' }, { upTo: n, c: 'good' }]} to="/admin/health" />
      ) : (
        <Stat label="מכשירים מגיבים" value="—" to="/admin/health" />
      )}
    </div>
  );
}

// Drill-down from the "מכשירים מגיבים" tile: every device's deep health plus the
// incident trail, with filters on all fields driving the summary tiles.
export function DeviceHealth() {
  const [m, setM] = useState(null);
  const [error, setError] = useState(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [kind, setKind] = useState('');
  useInterval(() => adminApi.get('/monitoring').then(setM).catch(setError), 10_000);
  if (!m) return <p className="text-muted">טוען…</p>;
  const h = m.health;
  if (!h) return <p className="text-muted">אין עדיין נתוני בריאות (המוניטור טרם השלים בדיקה).</p>;

  const text = q.trim();
  const devStatus = (d) => (d.prod_only ? 'prod_only' : d.reachable ? 'reachable' : 'unreachable');
  const devices = h.devices.filter((d) => (!text || d.name.includes(text)) && (!status || devStatus(d) === status));
  const incidents = h.incidents.filter((i) => (!kind || i.kind === kind)
    && (!text || i.subject.includes(text) || (INCIDENT_LABELS[i.kind] || i.kind).includes(text)));
  // Dev servers talk to a local broker, so mqtt devices can't be probed from here —
  // say it once instead of repeating the note on every row.
  const allProdOnly = h.devices.length > 0 && h.devices.every((d) => d.prod_only);
  const filtering = text || status || kind;

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <h2 className="font-bold text-xl">בריאות מכשירים</h2>
        <div className="flex gap-2 items-center flex-wrap">
          <Input className="w-40" placeholder="חיפוש לפי שם" value={q} onChange={(e) => setQ(e.target.value)} />
          <FilterSelect className="py-2 text-sm" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">כל הסטטוסים</option>
            <option value="reachable">מגיב</option>
            <option value="unreachable">לא מגיב</option>
            <option value="prod_only">מנוטר בפרודקשן</option>
          </FilterSelect>
          <FilterSelect className="py-2 text-sm" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">כל סוגי האירועים</option>
            {Object.entries(INCIDENT_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </FilterSelect>
          {filtering && (
            <Button variant="ghost" onClick={() => { setQ(''); setStatus(''); setKind(''); }}>נקה סינון</Button>
          )}
        </div>
      </div>
      <ErrorNote error={error} />
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="מגיבים" value={devices.filter((d) => !d.prod_only && d.reachable).length} ok />
        <Stat label="לא מגיבים" value={devices.filter((d) => !d.prod_only && !d.reachable).length} ok={devices.every((d) => d.prod_only || d.reachable)} />
        <Stat label="מנוטרים בפרודקשן בלבד" value={devices.filter((d) => d.prod_only).length} />
        <Stat label="אירועים (מסונן)" value={incidents.length} />
      </div>
      <Card>
        <h3 className="font-bold mb-2">מכשירים</h3>
        {allProdOnly && (
          <p className="text-muted text-sm mb-2">שרת פיתוח מחובר לברוקר מקומי — הבדיקה העמוקה רצה בפרודקשן בלבד.</p>
        )}
        {devices.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm border-b border-line last:border-0 py-1.5">
            <b>{d.name}</b>
            {d.prod_only
              ? (!allProdOnly && <span className="text-muted text-xs">מנוטר בפרודקשן בלבד</span>)
              : <Badge ok={d.reachable}>{d.reachable ? 'מגיב' : `לא מגיב (${d.failures || 0})`}</Badge>}
            {d.reachable && <>
              <span className="text-muted">פעיל {fmtUptime(d.uptime_s)}</span>
              <span className="text-muted" dir="ltr">RAM {Math.round((d.ram_free || 0) / 1024)}KB</span>
              {d.temps?.length > 0 && <span className="text-muted" dir="ltr">{d.temps.map((t) => `${Math.round(t)}°C`).join(' / ')}</span>}
              {d.fw_auto?.state === 'updating'
                ? <Badge ok>מתעדכן לקושחה {d.fw_auto.to}…</Badge>
                : d.fw_update && <>
                  <Badge ok={false}>עדכון קושחה {d.fw_update}</Badge>
                  {/* inline, not a tooltip — the page is read on phones */}
                  {d.fw_auto?.why_he && <span className="text-muted text-xs">{d.fw_auto.why_he}</span>}
                </>}
              {d.auto_rebooted && <Badge ok={false}>אותחל יזומות</Badge>}
              {d.channels?.map((c) => (
                <span key={c.ch} className={`text-xs ${(c.dead && d.unit_dead) || c.errors?.length ? 'text-red-600 font-bold' : 'text-muted'}`}
                  title={c.idles ? 'עומס תרמוסטטי (נראה במנוחה ב-0W) — לא נכלל בבדיקת הממסרים'
                    : c.expected_w != null ? `צריכה אופיינית כשדולק: ~${Math.round(c.expected_w)}W` : 'עומס טרם נלמד'}>
                  {c.name || `ערוץ ${c.ch}`}: {c.on ? `${Math.round(c.apower)}W${c.current != null ? ` / ${Math.round(c.current * 1000)}mA` : ''}` : 'כבוי'}{c.dead && !d.unit_dead ? ' · ללא צריכה' : ''}{c.errors?.length ? ` ⚠ ${c.errors.join(',')}` : ''}
                </span>
              ))}
              {/* Red only on the UNIT verdict — a single channel at 0W is a wall switch or a thermostat until the gates agree (dead-relay.js). */}
              {d.unit_dead && <Badge ok={false}>ממסרים דולקים ללא צריכה — אתחול</Badge>}
              {!d.unit_dead && d.dead_gate?.dead > 0 && (
                <span className="text-muted text-xs" title="ערוצים ללא צריכה שלא הגיעו לפסק דין: נדרשים לפחות 2 ערוצים עם עומס ידוע, כולם ללא זרם, שנפלו יחד">
                  ({d.dead_gate.dead}/{d.dead_gate.watched} ללא זרם{d.dead_gate.watched >= 2 && d.dead_gate.dead === d.dead_gate.watched && !d.dead_gate.together ? ', לא יחד' : ''})
                </span>
              )}
            </>}
          </div>
        ))}
        {devices.length === 0 && <p className="text-muted text-sm">לא נמצאו מכשירים</p>}
      </Card>
      <Card>
        <div className="flex justify-between items-baseline mb-2">
          <h3 className="font-bold">אירועי בריאות</h3>
          <span className="text-muted text-xs">נשמרים {h.incidents.length ? `${h.incidents.length} ` : ''}האירועים האחרונים מאז עליית השרת · נבדק {new Date(h.checked_at).toLocaleTimeString('he-IL')}</span>
        </div>
        {incidents.map((i, idx) => (
          <div key={idx} className="text-sm border-b border-line last:border-0 py-1">
            <span className="text-muted" dir="ltr">{new Date(i.at).toLocaleString('he-IL')}</span>{' '}
            <b>{INCIDENT_LABELS[i.kind] || i.kind}</b> — {i.subject} <span className="text-muted">({i.detail})</span>
          </div>
        ))}
        {incidents.length === 0 && <p className="text-muted text-sm">אין אירועים{filtering ? ' (מסונן)' : ''}</p>}
      </Card>
    </div>
  );
}

export function Monitoring() {
  const [m, setM] = useState(null);
  const [error, setError] = useState(null);
  useInterval(() => adminApi.get('/monitoring').then(setM).catch(setError), 10_000);
  if (!m) return <p className="text-muted">טוען…</p>;
  return (
    <div className="space-y-4">
      <h2 className="font-bold text-xl">ניטור</h2>
      <ErrorNote error={error} />
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Gauge label="מכשירים מחוברים" value={m.devices_online} max={Math.max(m.devices_total, 1)}
          center={`${m.devices_online}/${m.devices_total}`}
          zones={m.devices_total > 0
            ? [{ upTo: m.devices_total * 0.5, c: 'bad' }, { upTo: m.devices_total * 0.9, c: 'warn' }, { upTo: m.devices_total, c: 'good' }]
            : null}
          to="/admin/devices" />
        <Gauge label="פקודות ממתינות" value={m.commands_pending} max={niceMax(m.commands_pending, 10)}
          zones={(() => { const x = niceMax(m.commands_pending, 10); return [{ upTo: x * 0.5, c: 'good' }, { upTo: x * 0.8, c: 'warn' }, { upTo: x, c: 'bad' }]; })()}
          to="/admin/commands?status=pending" />
        <Gauge label="פקודות שנכשלו (24ש)" value={m.commands_failed_24h} max={niceMax(m.commands_failed_24h, 5)}
          zones={[{ upTo: 0.5, c: 'good' }, { upTo: 2, c: 'warn' }, { upTo: niceMax(m.commands_failed_24h, 5), c: 'bad' }]}
          to="/admin/commands?status=failed" />
        <Gauge label="כשלי זיהוי (24ש)" value={m.auth_failures_24h} max={niceMax(m.auth_failures_24h, 10)}
          zones={[{ upTo: 4, c: 'good' }, { upTo: 9, c: 'warn' }, { upTo: niceMax(m.auth_failures_24h, 10), c: 'bad' }]}
          to="/admin/call-logs" />
        <WarningLamp on={m.broker_ok} label="ברוקר MQTT" />
      </div>
      {/* provider balances (Yemot units, Anthropic credit) — moved here from עלויות קול */}
      {adminRole() === 'superadmin' && <ProviderBalances />}
      <HealthSection h={m.health} />
      {m.sync_errors.length > 0 && (
        <Card>
          <h3 className="font-bold text-off mb-2">שגיאות סנכרון</h3>
          {m.sync_errors.map((d) => (
            <div key={d.id} className="text-sm border-b border-line last:border-0 py-1">
              <b>{d.name}</b> <span dir="ltr">{d.device_uid}</span> — {d.sync_error} (v{d.schedule_version}, ack v{d.device_ack_version})
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}

// menu_path steps (see src/ivr/router.js appendPath calls) → Hebrew chip + tone.
const STEP_LABELS = {
  main: { label: 'תפריט ראשי' },
  pin: { label: 'הזנת קוד' },
  auth: { label: 'זיהוי' },
  unknown: { label: 'מתקשר לא מזוהה', tone: 'warn' },
  auth_fail: { label: 'זיהוי נכשל', tone: 'bad' },
  immediate_on: { label: 'הדלקה מיידית' },
  immediate_off: { label: 'כיבוי מיידי' },
  schedule: { label: 'יצירת תזמון' },
  status: { label: 'שמיעת מצב' },
  ok: { label: 'בוצע ✓', tone: 'good' },
  sched_saved: { label: 'תזמון נשמר ✓', tone: 'good' },
};
const OUTCOME_LABELS = {
  command: 'פקודה', schedule: 'תזמון', status: 'סטטוס',
  auth_fail: 'כשל זיהוי', abandoned: 'נותקה באמצע',
  info: 'שמע מידע', voicemail: 'השאיר הודעה', agent: 'הועבר לנציג', service: 'שירות לקוחות',
};

// Hour dropdown for the call-log filters: empty = the whole day.
function stepChip(step) {
  if (step.startsWith('relay:')) return { label: `ממסר ${step.slice(6)}` };
  if (step.startsWith('fail:')) return { label: `נכשל: ${step.slice(5)}`, tone: 'bad' };
  return STEP_LABELS[step] || { label: step };
}

// The call's route through the IVR as a breadcrumb of chips (RTL: flows right→left).
export function MenuPath({ path }) {
  if (!path) return <span className="text-muted">—</span>;
  const steps = path.split('>').map(stepChip);
  const toneCls = {
    good: 'bg-on-bg text-on',
    bad: 'bg-off-bg text-off',
    warn: 'bg-off-bg text-off',
  };
  return (
    <span className="inline-flex items-center gap-1 flex-wrap">
      {steps.map((s, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <span className="text-muted text-xs">←</span>}
          <span className={`inline-block text-[12px] font-medium rounded-full px-2 py-0.5 whitespace-nowrap ${toneCls[s.tone] || 'bg-surface2 border border-line'}`}>
            {s.label}
          </span>
        </span>
      ))}
    </span>
  );
}

export function CallLogs() {
  const [logs, setLogs] = useState(null);
  const [users, setUsers] = useState([]);
  const [userId, setUserId] = useState('');
  const [phone, setPhone] = useState('');
  const [range, setRange] = useState('all');
  const [custom, setCustom] = useState({ fromDate: '', fromHour: '', toDate: '', toHour: '' });
  const { error, run, setError } = useAsync();

  // Period preset (last hours / days) or a custom date+hour range, server-side.
  // DB stores UTC — the local bounds are converted before querying. The user
  // dropdown is also server-side (user_id). Phone filters client-side so it
  // reacts on every keystroke.
  useEffect(() => { adminApi.get('/users').then(setUsers).catch(setError); }, []);
  // Memoized per selection: a relative preset would otherwise yield a new stamp
  // on every render and re-fetch endlessly.
  const { from = '', to = '' } = useMemo(() => rangeStamps(range, custom), [range, custom]);
  useEffect(() => {
    run(async () => {
      const q = new URLSearchParams();
      if (userId) q.set('user_id', userId);
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      const qs = q.toString();
      setLogs(await adminApi.get(`/call-logs${qs ? `?${qs}` : ''}`));
    }).catch(setError);
  }, [userId, from, to]);

  const digits = phone.replace(/\D/g, '');
  const sort = useSort();
  const shown = sort.apply((logs || []).filter((l) => !digits || String(l.phone).replace(/\D/g, '').includes(digits)), {
    when: (l) => (l.started_at ? new Date(l.started_at).getTime() : null), user: (l) => l.user_name, phone: (l) => l.phone,
    path: (l) => l.menu_path, outcome: (l) => OUTCOME_LABELS[l.outcome] || l.outcome,
  });
  const filtering = digits || userId || range !== 'all';

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <h2 className="font-bold text-xl">יומני שיחות</h2>
        <div className="flex gap-2 items-center flex-wrap">
          <SearchSelect className="w-48" value={userId} onChange={setUserId} allLabel="כל המשתמשים" placeholder="חיפוש משתמש…"
            options={users.map((u) => ({ value: String(u.id), label: u.full_name, hint: `#${u.id}`, search: u.ivr_code }))} />
          <Input dir="ltr" className="w-40" placeholder="סינון לפי טלפון" value={phone} onChange={(e) => setPhone(e.target.value)} />
          <RangeFilter value={range} onChange={setRange} keys={RANGE_LOG} hours
            custom={custom} onCustom={(p) => setCustom((c) => ({ ...c, ...p }))} />
          {filtering && (
            <Button variant="ghost" onClick={() => { setUserId(''); setPhone(''); setRange('all'); setCustom({ fromDate: '', fromHour: '', toDate: '', toHour: '' }); }}>נקה סינון</Button>
          )}
        </div>
      </div>
      <ErrorNote error={error} />
      {logs && <p className="text-muted text-sm">{shown.length} שיחות{filtering ? ' (מסונן)' : ''}</p>}
      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-right text-muted border-b border-line">
              <SortTh k="when" sort={sort} className="p-2!">מתי</SortTh><SortTh k="user" sort={sort} className="p-2!">משתמש</SortTh><SortTh k="phone" sort={sort} className="p-2!">טלפון</SortTh><SortTh k="path" sort={sort} className="p-2!">מסלול תפריט</SortTh><SortTh k="outcome" sort={sort} className="p-2!">תוצאה</SortTh>
            </tr>
          </thead>
          <tbody>
            {shown.map((l) => (
              <tr key={l.id} className="border-b border-line last:border-0">
                <td className="p-2 whitespace-nowrap">{new Date(l.started_at).toLocaleString('he-IL')}</td>
                <td className="p-2 whitespace-nowrap">{l.user_name || <span className="text-muted">לא רשום</span>}</td>
                <td className="p-2" dir="ltr">
                  {l.phone ? <Link to={`/admin/contact?phone=${encodeURIComponent(l.phone)}`} className="text-accent-dk hover:underline">{l.phone}</Link> : '—'}
                </td>
                <td className="p-2"><MenuPath path={l.menu_path} /></td>
                <td className="p-2"><Badge ok={!['auth_fail', 'abandoned'].includes(l.outcome)}>{OUTCOME_LABELS[l.outcome] || l.outcome || '—'}</Badge></td>
              </tr>
            ))}
            {shown.length === 0 && logs && (
              <tr><td className="p-4 text-muted text-center" colSpan={5}>לא נמצאו שיחות</td></tr>
            )}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

export function Commands() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [params] = useSearchParams();
  const status = params.get('status') || '';
  useEffect(() => {
    setRows(null);
    adminApi.get(`/commands${status ? `?status=${status}` : ''}`).then(setRows).catch(setError);
  }, [status]);
  const title = status === 'pending' ? 'פקודות ממתינות' : status === 'failed' ? 'פקודות שנכשלו (24ש)' : 'כל הפקודות';
  const sort = useSort();
  const shown = sort.apply(rows || [], {
    when: (c) => (c.requested_at ? new Date(c.requested_at).getTime() : null), device: (c) => c.device_name, relay: (c) => c.relay_name,
    action: (c) => c.action, source: (c) => c.source, status: (c) => c.status,
  });
  return (
    <div className="space-y-4">
      <h2 className="font-bold text-xl">{title}</h2>
      <ErrorNote error={error} />
      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-right text-muted border-b border-line">
              <SortTh k="when" sort={sort} className="p-2!">מתי</SortTh><SortTh k="device" sort={sort} className="p-2!">מכשיר</SortTh><SortTh k="relay" sort={sort} className="p-2!">ערוץ</SortTh>
              <SortTh k="action" sort={sort} className="p-2!">פעולה</SortTh><SortTh k="source" sort={sort} className="p-2!">מקור</SortTh><SortTh k="status" sort={sort} className="p-2!">סטטוס</SortTh>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <tr key={c.id} className="border-b border-line last:border-0">
                <td className="p-2 whitespace-nowrap">{new Date(c.requested_at).toLocaleString('he-IL')}</td>
                <td className="p-2">{c.device_name} <span className="text-muted text-xs">{c.owner_name}</span></td>
                <td className="p-2">{c.relay_name}</td>
                <td className="p-2">{c.action === 'on' ? 'הדלקה' : 'כיבוי'}</td>
                <td className="p-2" dir="ltr">{c.source}</td>
                <td className="p-2"><Badge ok={c.status === 'acked' && !VERIFY_WARN.has(c.verify)}>{c.status}{c.fail_reason ? ` (${FAIL_HE[c.fail_reason] || c.fail_reason})` : ''}{VERIFY_HE[c.verify] ? ` · ${VERIFY_HE[c.verify]}` : ''}{c.verify_ma != null ? ` · ${c.verify_ma}mA` : ''}</Badge></td>
              </tr>
            ))}
            {rows && rows.length === 0 && <tr><td colSpan={6} className="p-6 text-center text-muted">אין פקודות</td></tr>}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

export function AdminSchedules() {
  const [schedules, setSchedules] = useState(null);
  const [fUser, setFUser] = useState('');
  const [fDevice, setFDevice] = useState('');
  const { busy, error, run, setError } = useAsync();
  const refresh = async () => setSchedules(await adminApi.get('/schedules'));
  useEffect(() => { refresh().catch(setError); }, []);
  // Admin changes to a user's schedule go through a confirm modal — the schedule
  // belongs to someone else, so nothing applies on a bare click.
  const [confirming, setConfirming] = useState(null); // {action:'toggle'|'remove', s}
  const applyConfirmed = () => run(async () => {
    const { action, s } = confirming;
    if (action === 'remove') await adminApi.del(`/schedules/${s.id}`);
    else await adminApi.patch(`/schedules/${s.id}`, { is_enabled: !s.is_enabled });
    setConfirming(null);
    await refresh();
  });

  // Dropdown options come from the full list; the rows filter client-side.
  const all = schedules || [];
  const users = [...new Map(all.filter((s) => s.user_id != null).map((s) => [s.user_id, s.user_name || `#${s.user_id}`])).entries()];
  // Device options follow the chosen user; a device of someone else is dropped.
  const devices = [...new Map(all.filter((s) => !fUser || String(s.user_id) === fUser)
    .map((s) => [s.device_id, s.device_name])).entries()];
  const pickUser = (user_id) => {
    setFUser(user_id);
    if (user_id && fDevice && !all.some((s) => String(s.device_id) === fDevice && String(s.user_id) === user_id)) setFDevice('');
  };
  const shown = all.filter((s) =>
    (!fUser || String(s.user_id) === fUser) && (!fDevice || String(s.device_id) === fDevice));
  const filtering = fUser || fDevice;

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center gap-2 flex-wrap">
        <h2 className="font-bold text-xl">תזמונים (כל המשתמשים)</h2>
        <div className="flex gap-2 items-center flex-wrap">
          <FilterSelect className="py-2 text-sm w-40" value={fUser} onChange={(e) => pickUser(e.target.value)}>
            <option value="">כל המשתמשים</option>
            {users.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </FilterSelect>
          <FilterSelect className="py-2 text-sm w-40" value={fDevice} onChange={(e) => setFDevice(e.target.value)}>
            <option value="">כל המכשירים</option>
            {devices.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </FilterSelect>
          {filtering && (
            <Button variant="ghost" onClick={() => { setFUser(''); setFDevice(''); }}>נקה סינון</Button>
          )}
        </div>
      </div>
      <ErrorNote error={error} />
      {schedules && <p className="text-muted text-sm">{shown.length} תזמונים{filtering ? ' (מסונן)' : ''}</p>}
      {shown.length === 0 && schedules && <Card className="text-muted">לא נמצאו תזמונים</Card>}
      {/* Hierarchy: user → device → the device's schedules. */}
      {(() => {
        // Channel identity dot, mapped per user over the relays present in their
        // schedules (the admin list has no full relay roster; within this page
        // the assignment is stable — built from the UNfiltered list).
        const userColorOf = new Map();
        for (const s of all) {
          const uKey = s.user_id ?? 'none';
          if (!userColorOf.has(uKey)) userColorOf.set(uKey, []);
          userColorOf.get(uKey).push(s.relay_id);
        }
        for (const [k, ids] of userColorOf) userColorOf.set(k, channelColorOf(ids));
        const byUser = new Map();
        for (const s of shown) {
          const uKey = s.user_id ?? 'none';
          if (!byUser.has(uKey)) byUser.set(uKey, { name: s.user_name || `#${s.user_id}`, devices: new Map(), n: 0 });
          const u = byUser.get(uKey);
          u.n += 1;
          if (!u.devices.has(s.device_id)) u.devices.set(s.device_id, { name: s.device_name, items: [] });
          u.devices.get(s.device_id).items.push(s);
        }
        const describe = (s) => (s.repeat_type === 'once'
          ? [
            s.on_time && `הדלקה ${String(s.on_date).slice(0, 10)} ${s.on_time}`,
            s.off_time && `כיבוי ${String(s.off_date).slice(0, 10)} ${s.off_time}`,
          ].filter(Boolean).join(' ← ')
          : [
            s.on_time && `הדלקה ${s.on_day_of_week == null ? 'כל יום' : DAY_NAMES[s.on_day_of_week]} ${s.on_time}`,
            s.off_time && `כיבוי ${s.off_day_of_week == null ? 'כל יום' : DAY_NAMES[s.off_day_of_week]} ${s.off_time}`,
          ].filter(Boolean).join(' ← '));
        return [...byUser.values()].map((u, ui) => (
          <div key={ui} className="mb-7">
            {/* user band */}
            <div className="flex items-center gap-2.5 mb-2.5">
              <span className="w-8 h-8 rounded-full bg-accent text-white grid place-items-center shrink-0"><UserRound size={16} /></span>
              <h3 className="font-bold text-[17px]">{u.name}</h3>
              <span className="text-muted text-sm">{u.n === 1 ? 'תזמון אחד' : `${u.n} תזמונים`}</span>
            </div>
            {[...u.devices.values()].map((d, di) => (
              <Card key={di} flush className="overflow-hidden mb-3 ms-4">
                <div className="flex items-center gap-2 px-4 py-2 bg-[#E4EFFE]/60 border-b border-line">
                  <House size={14} className="text-accent-dk" />
                  <b className="text-sm">{d.name}</b>
                  <span className="text-muted text-xs ms-auto">{d.items.length === 1 ? 'תזמון אחד' : `${d.items.length} תזמונים`}</span>
                </div>
                {d.items.map((s, i) => (
                  <div key={s.id} className={`flex items-center justify-between flex-wrap gap-2 px-4 py-2.5 ${i > 0 ? 'border-t border-line' : ''} ${s.is_enabled ? '' : 'opacity-60'}`}>
                    <div className="text-sm">
                      <ChannelDot color={userColorOf.get(s.user_id ?? 'none')(s.relay_id)} size={9} className="me-1.5 -mb-px" />
                      <b>{s.relay_name}</b>
                      {' — '}
                      {/* One-sided schedules render only their present side. */}
                      {describe(s)}
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge ok={s.sync_status === 'synced'}>{s.sync_status}</Badge>
                      <Badge ok={!!s.is_enabled}>{s.is_enabled ? 'פעיל' : 'מושבת'}</Badge>
                      <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={busy} onClick={() => setConfirming({ action: 'toggle', s, user: u.name })}>{s.is_enabled ? 'השבת' : 'הפעל'}</Button>
                      <Button variant="danger" className="!px-2 !py-1 text-xs" disabled={busy} onClick={() => setConfirming({ action: 'remove', s, user: u.name })}>מחק</Button>
                    </div>
                  </div>
                ))}
              </Card>
            ))}
          </div>
        ));
      })()}

      <Modal open={!!confirming} onClose={() => setConfirming(null)}
        title={confirming?.action === 'remove' ? 'מחיקת תזמון' : (confirming?.s.is_enabled ? 'השבתת תזמון' : 'הפעלת תזמון')}>
        {confirming && (
          <div className="space-y-3">
            <p className="text-sm">
              {confirming.action === 'remove' ? 'למחוק את התזמון של ' : (confirming.s.is_enabled ? 'להשבית את התזמון של ' : 'להפעיל את התזמון של ')}
              <b>{confirming.user}</b> ({confirming.s.relay_name} — {confirming.s.device_name})?
              {confirming.action === 'remove' && ' פעולה זו אינה ניתנת לשחזור.'}
            </p>
            <ErrorNote error={error} />
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>ביטול</Button>
              <Button variant={confirming.action === 'remove' ? 'danger' : 'primary'} disabled={busy} onClick={applyConfirmed}>
                {confirming.action === 'remove' ? 'מחק' : (confirming.s.is_enabled ? 'השבת' : 'הפעל')}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export function SystemSettings() {
  const [settings, setSettings] = useState(null);
  const [dirty, setDirty] = useState({});
  const { busy, error, run, setError } = useAsync();
  useEffect(() => { adminApi.get('/settings').then(setSettings).catch(setError); }, []);
  const save = () => run(async () => {
    await adminApi.put('/settings', { settings: Object.entries(dirty).map(([setting_key, setting_value]) => ({ setting_key, setting_value })) });
    setDirty({});
  });
  if (!settings) return <p className="text-muted">טוען…</p>;
  return (
    <div className="space-y-6">
      <EmergencyOnCall />
      <div className="flex justify-between items-center">
        <h2 className="font-bold text-xl">הגדרות מערכת (טקסטים של המענה)</h2>
        <Button disabled={busy || !Object.keys(dirty).length} onClick={save}>שמור ({Object.keys(dirty).length})</Button>
      </div>
      <ErrorNote error={error} />
      <Card className="space-y-3">
        {settings.map((s) => (
          <label key={s.setting_key} className="block">
            <span className="text-sm text-muted" dir="ltr">{s.setting_key}</span>
            {s.description && <span className="text-xs text-muted"> — {s.description}</span>}
            <Input defaultValue={s.setting_value} onChange={(e) => setDirty({ ...dirty, [s.setting_key]: e.target.value })} />
          </label>
        ))}
      </Card>
    </div>
  );
}

// תורנות חירום — who the phone service menu's "חירום" (option 3) live-transfers to.
// The default admin handles emergencies; day/time windows reassign them (e.g. every
// Sunday 08:00–13:00 → someone else). Numbers are the admins' saved phones, so an
// admin without a phone can't be rung (flagged here). Saving is an admin change →
// confirm popup. A missed emergency emails the on-call admin + superadmins.
function EmergencyOnCall() {
  const [cfg, setCfg] = useState(null); // { default_admin, ring_seconds, windows, admins }
  const [confirm, setConfirm] = useState(false);
  const { busy, error, run, setError } = useAsync();
  const load = () => adminApi.get('/emergency-oncall').then(setCfg).catch(setError);
  useEffect(() => { load(); }, []);
  if (!cfg) return null;

  const admins = cfg.admins || [];
  const adminById = (id) => admins.find((a) => Number(a.id) === Number(id));
  const phoneless = (id) => { const a = adminById(id); return a && !a.phone; };
  const set = (patch) => setCfg((c) => ({ ...c, ...patch }));
  const setWin = (i, patch) => set({ windows: cfg.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) });
  const addWin = () => set({ windows: [...cfg.windows, { admin_id: '', type: 'weekly', dow: '', start: '', end: '' }] });
  const delWin = (i) => set({ windows: cfg.windows.filter((_, j) => j !== i) });

  // What the server will reject — surfaced before the confirm so nothing half-saves.
  const problems = [];
  if (!cfg.default_admin) problems.push('לא נבחר מנהל ברירת מחדל (תורן קבוע).');
  else if (phoneless(cfg.default_admin)) problems.push('למנהל ברירת המחדל אין מספר טלפון — לא ניתן יהיה לחייג אליו.');
  cfg.windows.forEach((w, i) => {
    const n = i + 1;
    if (!w.admin_id) problems.push(`חלון ${n}: לא נבחר מנהל.`);
    else if (phoneless(w.admin_id)) problems.push(`חלון ${n}: למנהל אין מספר טלפון.`);
    if (!w.start || !w.end) problems.push(`חלון ${n}: חסרה שעת התחלה או סיום.`);
    if (w.type === 'once' ? !w.date : !w.dow) problems.push(`חלון ${n}: ${w.type === 'once' ? 'חסר תאריך' : 'לא נבחר יום'}.`);
  });

  const doSave = () => run(async () => {
    await adminApi.put('/emergency-oncall', {
      default_admin: cfg.default_admin || null,
      ring_seconds: Number(cfg.ring_seconds) || 25,
      windows: cfg.windows.map((w) => ({
        admin_id: Number(w.admin_id), start: w.start, end: w.end, type: w.type === 'once' ? 'once' : 'weekly',
        ...(w.type === 'once' ? { date: w.date } : { dow: Number(w.dow) }),
      })),
    });
    setConfirm(false);
    await load();
  });
  const onSave = () => { if (problems.length) { setError(new Error(problems[0])); return; } setConfirm(true); };

  const adminLabel = (a) => `${a.name}${a.phone ? ` · ${a.phone}` : ' · ללא טלפון'}`;

  return (
    <Card className="space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h2 className="font-bold text-xl flex items-center gap-2"><Siren size={18} /> תורנות חירום (העברת שיחת חירום בטלפון)</h2>
        <Button disabled={busy} onClick={onSave}>שמירה</Button>
      </div>
      <p className="text-sm text-muted">
        במוקד הטלפוני, בתפריט שירות לקוחות, לחיצה על 3 מעבירה שיחת חירום לתורן. כברירת מחדל התורן הוא המנהל שנבחר כאן;
        אפשר להוסיף חלונות של יום ושעה שבהם התורן יהיה מישהו אחר. אם אין מענה — המתקשר משאיר הודעה ונשלחת התראה מיידית במייל לתורן ולמנהלי העל.
        הטלפון נלקח מרשומת המנהל ב״מנהלים״.
      </p>
      <ErrorNote error={error} />

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-sm text-muted">תורן ברירת מחדל</span>
          <Select value={cfg.default_admin || ''} onChange={(e) => set({ default_admin: e.target.value ? Number(e.target.value) : null })}>
            <option value="">— בחרו מנהל —</option>
            {admins.map((a) => <option key={a.id} value={a.id}>{adminLabel(a)}</option>)}
          </Select>
          {cfg.default_admin && phoneless(cfg.default_admin) && <span className="text-xs text-red-600">למנהל זה אין מספר טלפון שמור.</span>}
        </label>
        <label className="block">
          <span className="text-sm text-muted">משך צלצול לפני ״אין מענה״ (שניות)</span>
          <Input type="number" min={5} max={120} value={cfg.ring_seconds ?? 25}
            onChange={(e) => set({ ring_seconds: e.target.value })} />
        </label>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-sm">חלונות תורנות ({cfg.windows.length})</h3>
          <Button variant="ghost" className="text-sm" onClick={addWin}><Plus size={14} /> הוספת חלון</Button>
        </div>
        {!cfg.windows.length && <p className="text-sm text-muted">אין חלונות — כל שיחות החירום מגיעות לתורן ברירת המחדל.</p>}
        {cfg.windows.map((w, i) => (
          <div key={i} className="rounded-lg border border-line p-3 space-y-2">
            <div className="flex flex-wrap items-end gap-2">
              <label className="block grow min-w-[10rem]">
                <span className="text-xs text-muted">תורן</span>
                <Select value={w.admin_id || ''} onChange={(e) => setWin(i, { admin_id: e.target.value ? Number(e.target.value) : '' })}>
                  <option value="">— מנהל —</option>
                  {admins.map((a) => <option key={a.id} value={a.id}>{adminLabel(a)}</option>)}
                </Select>
              </label>
              <label className="block">
                <span className="text-xs text-muted">סוג</span>
                <Select value={w.type} onChange={(e) => setWin(i, { type: e.target.value })}>
                  <option value="weekly">כל שבוע ביום…</option>
                  <option value="once">תאריך חד־פעמי</option>
                </Select>
              </label>
              {w.type === 'once' ? (
                <label className="block">
                  <span className="text-xs text-muted">תאריך</span>
                  <Input type="date" value={w.date || ''} onChange={(e) => setWin(i, { date: e.target.value })} />
                </label>
              ) : (
                <label className="block">
                  <span className="text-xs text-muted">יום</span>
                  <Select value={w.dow || ''} onChange={(e) => setWin(i, { dow: e.target.value ? Number(e.target.value) : '' })}>
                    <option value="">— יום —</option>
                    {Object.entries(DAY_NAMES).map(([n, he]) => <option key={n} value={n}>{he}</option>)}
                  </Select>
                </label>
              )}
              <label className="block">
                <span className="text-xs text-muted">משעה</span>
                <Input type="time" value={w.start || ''} onChange={(e) => setWin(i, { start: e.target.value })} />
              </label>
              <label className="block">
                <span className="text-xs text-muted">עד שעה</span>
                <Input type="time" value={w.end || ''} onChange={(e) => setWin(i, { end: e.target.value })} />
              </label>
              <Button variant="ghost" className="text-red-600" onClick={() => delWin(i)} aria-label="הסרת חלון"><Trash2 size={16} /></Button>
            </div>
            {w.admin_id && phoneless(w.admin_id) && <span className="text-xs text-red-600">למנהל זה אין מספר טלפון שמור.</span>}
          </div>
        ))}
      </div>

      <Modal open={confirm} title="שמירת תורנות חירום" onClose={() => setConfirm(false)}>
        <p className="text-sm">לשמור את הגדרות תורנות החירום? ההעברה בשיחות חירום תפעל לפיהן מיד.</p>
        <div className="flex gap-2 justify-end mt-4">
          <Button variant="ghost" onClick={() => setConfirm(false)}>ביטול</Button>
          <Button disabled={busy} onClick={doSave}>שמירה</Button>
        </div>
      </Modal>
    </Card>
  );
}

// Passkeys (fingerprint / face / device PIN) for the logged-in admin — drives
// /passkeys/*. Adding one asks for a current 2FA code when 2FA is on.
function PasskeysCard({ twoFa }) {
  const [rows, setRows] = useState(null);
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const { busy, error, run, setError } = useAsync();
  const supported = browserSupportsWebAuthn();
  const refresh = async () => setRows((await adminApi.get('/passkeys')).rows);
  useEffect(() => { refresh().catch(setError); }, []);
  const add = () => run(async () => {
    const { challengeId, options } = await adminApi.post('/passkeys/register-options', twoFa ? { code } : {});
    let response;
    try { response = await startRegistration({ optionsJSON: options }); } catch (e) {
      if (e?.name === 'NotAllowedError') throw new Error('הרישום בוטל');
      if (e?.name === 'InvalidStateError') throw new Error('המפתח הזה כבר רשום');
      throw e;
    }
    await adminApi.post('/passkeys/register', { challengeId, response, label });
    setCode(''); setLabel('');
    await refresh();
  });
  const remove = (id) => run(async () => { await adminApi.del(`/passkeys/${id}`); await refresh(); });
  if (rows === null) return null;
  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-bold flex items-center gap-2"><Fingerprint size={18} /> מפתחות גישה (טביעת אצבע / Face ID) לחשבון שלי</h3>
        <Badge ok={rows.length > 0}>{rows.length ? `${rows.length} רשומים` : 'אין'}</Badge>
      </div>
      <ErrorNote error={error} />
      <p className="text-sm text-muted">מפתח גישה נרשם במכשיר שבו אתם עכשיו (טלפון או מחשב) ומאפשר כניסה לניהול בטביעת אצבע, זיהוי פנים או קוד המכשיר — בלי Google. המפתח עצמו לא עוזב את המכשיר.</p>
      {rows.map((r) => (
        <div key={r.id} className="flex items-center justify-between gap-2 text-sm">
          <span>{r.name}{r.backed_up ? ' · מסונכרן' : ''}<span className="text-muted"> · נוסף {String(r.created_at).slice(0, 10)}{r.last_used_at ? `, שימוש אחרון ${String(r.last_used_at).slice(0, 10)}` : ''}</span></span>
          <Button variant="danger" disabled={busy} onClick={() => remove(r.id)}>הסר</Button>
        </div>
      ))}
      {supported ? (
        <div className="flex flex-wrap gap-2 items-center">
          <Input className="w-40" placeholder="שם (למשל: הטלפון שלי)" value={label} onChange={(e) => setLabel(e.target.value)} />
          {twoFa && <Input dir="ltr" inputMode="numeric" className="w-36" placeholder="קוד 2FA נוכחי" value={code} onChange={(e) => setCode(e.target.value)} />}
          <Button disabled={busy || (twoFa && code.length !== 6)} onClick={add}>+ הוסף מפתח במכשיר הזה</Button>
        </div>
      ) : <p className="text-sm text-muted">הדפדפן הזה אינו תומך במפתחות גישה.</p>}
    </Card>
  );
}

// 2FA (TOTP) self-enrollment for the logged-in admin — drives the /2fa/* endpoints.
// `enabled` and `refresh` come from the page, which shares them with PasskeysCard.
function TwoFactorCard({ enabled, refresh }) {
  const [setup, setSetup] = useState(null); // {qr, secret} while enrolling
  const [code, setCode] = useState('');
  const { busy, error, run, setError } = useAsync();

  const begin = () => run(async () => { setSetup(await adminApi.post('/2fa/setup', {})); setCode(''); });
  const enable = () => run(async () => { await adminApi.post('/2fa/enable', { code }); setSetup(null); setCode(''); await refresh(); });
  const disable = () => run(async () => { await adminApi.post('/2fa/disable', { code }); setCode(''); await refresh(); });

  if (enabled === null) return null;
  return (
    <Card className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-bold">אימות דו-שלבי (2FA) לחשבון שלי</h3>
        <Badge ok={enabled}>{enabled ? 'פעיל' : 'כבוי'}</Badge>
      </div>
      <ErrorNote error={error} />
      {!enabled && !setup && (
        <Button disabled={busy} onClick={begin}>הפעל אימות דו-שלבי</Button>
      )}
      {!enabled && setup && (
        <div className="space-y-3">
          <p className="text-sm">סרקו את הקוד באפליקציית אימות (Google Authenticator וכדומה), ואז הזינו את הקוד בן 6 הספרות לאישור.</p>
          <img alt="QR" className="mx-auto border border-line rounded-xl" src={setup.qr} />
          <p className="text-xs text-muted text-center" dir="ltr">{setup.secret}</p>
          <div className="flex gap-2">
            <Input dir="ltr" inputMode="numeric" placeholder="קוד בן 6 ספרות" value={code} onChange={(e) => setCode(e.target.value)} />
            <Button disabled={busy || code.length !== 6} onClick={enable}>אשר והפעל</Button>
          </div>
        </div>
      )}
      {enabled && (
        <div className="space-y-2">
          <p className="text-sm text-muted">לכיבוי — הזינו קוד נוכחי מהאפליקציה (הגנה מפני כיבוי על ידי מי שאינו בעל החשבון).</p>
          <div className="flex gap-2">
            <Input dir="ltr" inputMode="numeric" placeholder="קוד בן 6 ספרות" value={code} onChange={(e) => setCode(e.target.value)} />
            <Button variant="danger" disabled={busy || code.length !== 6} onClick={disable}>כבה 2FA</Button>
          </div>
        </div>
      )}
    </Card>
  );
}

export function Admins() {
  const [admins, setAdmins] = useState(null);
  const [form, setForm] = useState(null);
  const { busy, error, run, setError } = useAsync();
  const refresh = async () => setAdmins(await adminApi.get('/admins'));
  // The admin's own 2FA flag, read once for the page: the 2FA card changes it,
  // the passkeys card asks for a code only while it is on.
  const [twoFa, setTwoFa] = useState(null);
  const refreshTwoFa = async () => setTwoFa(Boolean((await adminApi.get('/2fa/status')).enabled));
  useEffect(() => { refresh().catch(setError); refreshTwoFa().catch(setError); }, []);
  const create = () => run(async () => { await adminApi.post('/admins', form); setForm(null); await refresh(); });
  // The admin's own phone: the number that gets the WhatsApp secretary and the
  // phone line's admin menu (admins.phone, superadmin rows only). Edited inline.
  const [phones, setPhones] = useState({});
  const phoneOf = (a) => (phones[a.id] ?? a.phone ?? '');
  const savePhone = (a) => run(async () => {
    await adminApi.patch(`/admins/${a.id}`, { phone: phoneOf(a).trim() });
    setPhones((prev) => { const next = { ...prev }; delete next[a.id]; return next; });
    await refresh();
  });
  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <h2 className="font-bold text-xl">מנהלים</h2>
        <Button onClick={() => setForm({ name: '', email: '', password: '', role: 'support' })}>+ מנהל</Button>
      </div>
      {twoFa !== null && <TwoFactorCard enabled={twoFa} refresh={refreshTwoFa} />}
      {twoFa !== null && <PasskeysCard twoFa={twoFa} />}
      <ErrorNote error={error} />
      {(admins || []).map((a) => (
        <Card key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div><b>{a.name}</b> <span className="text-muted text-sm" dir="ltr">{a.email}</span></div>
          <div className="flex gap-2 items-center flex-wrap">
            {a.role === 'superadmin' && (
              <span className="flex gap-1 items-center">
                <Input dir="ltr" className="w-36" placeholder="טלפון (מזכירה)" value={phoneOf(a)}
                  onChange={(e) => setPhones((prev) => ({ ...prev, [a.id]: e.target.value }))}
                  onKeyDown={(e) => { if (e.key === 'Enter') savePhone(a); }} />
                {phones[a.id] !== undefined && phones[a.id] !== (a.phone ?? '') && <Button disabled={busy} onClick={() => savePhone(a)}>שמור</Button>}
              </span>
            )}
            <Badge ok={a.role === 'superadmin'}>{a.role}</Badge>
            <Badge ok={!!a.is_active}>{a.is_active ? 'פעיל' : 'מנוטרל'}</Badge>
          </div>
        </Card>
      ))}
      {form && (
        <Card className="space-y-3">
          <Input placeholder="שם" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Input dir="ltr" placeholder="אימייל" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <Input dir="ltr" type="password" placeholder="סיסמה" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          <select className="border border-line rounded-xl px-3 py-2" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="support">support (קריאה בלבד)</option>
            <option value="superadmin">superadmin</option>
          </select>
          <Button disabled={busy} onClick={create}>צור</Button>
        </Card>
      )}
    </div>
  );
}

