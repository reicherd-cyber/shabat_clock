// Admin history: merged commands + call_logs for ALL users, every field filterable.
import { useEffect, useMemo, useState } from 'react';
import { adminApi } from '../api.js';
import { Card, Button, Input, SearchSelect, Badge, ErrorNote, useAsync, VERIFY_HE, VERIFY_WARN, FAIL_HE, RangeFilter, rangeStamps, RANGE_LOG, FilterSelect, useSort, SortTh } from '../ui.jsx';
import { MenuPath } from './Misc.jsx';

const SOURCE_HE = { ivr: 'טלפון', web: 'אתר', schedule: 'תזמון', admin: 'מנהל', whatsapp: 'וואטסאפ', system: 'שחזור אוטומטי' };
const STATUS_HE = { pending: 'ממתינה', sent: 'נשלחה', acked: 'בוצעה', failed: 'נכשלה' };
const OUTCOME_HE = { command: 'פקודה', schedule: 'תזמון', status: 'בירור מצב', auth_fail: 'כשל זיהוי', abandoned: 'נותקה באמצע', info: 'שמע מידע', voicemail: 'השאיר הודעה', agent: 'הועבר לנציג', service: 'שירות לקוחות' };

const EMPTY = { user_id: '', device_id: '', relay_id: '', type: '', action: '', source: '', status: '', outcome: '', phone: '', range: 'all', fromDate: '', fromHour: '', toDate: '', toHour: '' };

export default function AdminHistory() {
  const [f, setF] = useState(EMPTY);
  const [users, setUsers] = useState([]);
  const [devices, setDevices] = useState([]);
  const [relays, setRelays] = useState([]);
  const [items, setItems] = useState(null);
  // Column-header sort — of the rows loaded so far (the list is paged from the server).
  const sort = useSort();
  const sorted = useMemo(() => sort.apply(items || [], {
    when: (it) => (it.ts ? new Date(it.ts).getTime() : null), user: (it) => it.data.owner_name, type: (it) => it.type,
    detail: (it) => (it.type === 'cmd' ? `${it.data.relay_name || ''} ${it.data.device_name || ''}` : it.data.phone),
    result: (it) => (it.type === 'cmd' ? (STATUS_HE[it.data.status] || it.data.status) : (OUTCOME_HE[it.data.outcome] || it.data.outcome)),
  }), [items, sort.sort]); // eslint-disable-line react-hooks/exhaustive-deps
  const [cursor, setCursor] = useState(null);
  const { busy, error, run, setError } = useAsync();
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));
  const setEv = (k) => (e) => set(k)(e.target.value);
  // The three dropdowns cascade: user → their devices → that device's channels.
  // Picking upstream drops a downstream choice that no longer belongs.
  const setUser = (user_id) => setF((p) => {
    const device_id = !user_id || devices.some((d) => String(d.id) === p.device_id && String(d.user_id) === user_id) ? p.device_id : '';
    const relay_id = !user_id || relays.some((r) => String(r.id) === p.relay_id && String(r.user_id) === user_id) ? p.relay_id : '';
    return { ...p, user_id, device_id, relay_id };
  });
  const setDevice = (e) => setF((p) => {
    const device_id = e.target.value;
    const keep = !p.relay_id || relays.some((r) => String(r.id) === p.relay_id && (!device_id || String(r.device_id) === device_id));
    return { ...p, device_id, relay_id: keep ? p.relay_id : '' };
  });
  const deviceOptions = devices.filter((d) => !f.user_id || String(d.user_id) === f.user_id);
  const channelOptions = relays.filter((r) => (!f.device_id || String(r.device_id) === f.device_id)
    && (!f.user_id || String(r.user_id) === f.user_id));
  const deviceName = (id) => devices.find((d) => d.id === id)?.name || '';

  useEffect(() => {
    adminApi.get('/users').then(setUsers).catch(setError);
    adminApi.get('/devices').then(setDevices).catch(setError);
    adminApi.get('/relays').then(setRelays).catch(setError);
  }, []);

  // DB stores UTC — the preset / custom local range is converted before querying.
  // Stamps are fixed per selection so "load more" pages the same window a
  // relative preset opened with, instead of a window that slid meanwhile.
  const stamps = useMemo(() => rangeStamps(f.range, f), [f.range, f.fromDate, f.fromHour, f.toDate, f.toHour]);
  const buildQuery = () => {
    const q = new URLSearchParams();
    for (const k of ['user_id', 'device_id', 'relay_id', 'type', 'action', 'source', 'status', 'outcome', 'phone']) if (f[k]) q.set(k, f[k]);
    if (stamps.from) q.set('from', stamps.from);
    if (stamps.to) q.set('to', stamps.to);
    return q;
  };

  const load = (reset) => run(async () => {
    const q = buildQuery();
    q.set('limit', '50');
    if (!reset && cursor) q.set('cursor', cursor);
    const res = await adminApi.get(`/history?${q}`);
    setItems((prev) => (reset || !prev ? res.items : [...prev, ...res.items]));
    setCursor(res.next_cursor);
  });

  // Debounced refetch on any filter change (phone is a keystroke field).
  useEffect(() => {
    const t = setTimeout(() => load(true), f.phone ? 400 : 0);
    return () => clearTimeout(t);
  }, [f]);

  const filtering = Object.keys(EMPTY).some((k) => f[k] !== EMPTY[k]);
  // Server-side narrowing mirror: a command filter hides calls and vice versa (grey out the other group).
  const cmdOnly = !!(f.device_id || f.relay_id || f.action || f.source || f.status) || f.type === 'cmd';
  const callOnly = !!(f.outcome || f.phone) || f.type === 'call';

  return (
    <div className="space-y-4">
      <h2 className="font-bold text-xl">היסטוריה (כל המשתמשים)</h2>

      <Card className="space-y-3">
        <div className="flex gap-2 items-center flex-wrap">
          <SearchSelect className="w-48" value={f.user_id} onChange={setUser} allLabel="כל המשתמשים" placeholder="חיפוש משתמש…"
            options={users.map((u) => ({ value: String(u.id), label: u.full_name, hint: `#${u.id}`, search: u.ivr_code }))} />
          <FilterSelect className="py-2 text-sm w-36" value={f.type} onChange={setEv('type')}>
            <option value="">פקודות ושיחות</option>
            <option value="cmd">פקודות בלבד</option>
            <option value="call">שיחות בלבד</option>
          </FilterSelect>
          <RangeFilter value={f.range} onChange={set('range')} keys={RANGE_LOG} hours
            custom={f} onCustom={(p) => setF((x) => ({ ...x, ...p }))} />
          {filtering && <Button variant="ghost" onClick={() => setF(EMPTY)}>נקה סינון</Button>}
        </div>
        <div className={`flex gap-2 items-center flex-wrap ${callOnly ? 'opacity-40 pointer-events-none' : ''}`}>
          <span className="text-muted text-sm">פקודות:</span>
          <FilterSelect className="py-2 text-sm w-44" value={f.device_id} onChange={setDevice}>
            <option value="">כל המכשירים</option>
            {deviceOptions.map((d) => <option key={d.id} value={d.id}>{d.name}{f.user_id ? '' : ` (${d.owner_name})`}</option>)}
          </FilterSelect>
          <FilterSelect className="py-2 text-sm w-44" value={f.relay_id} onChange={setEv('relay_id')}>
            <option value="">כל הערוצים</option>
            {channelOptions.map((r) => (
              <option key={r.id} value={r.id}>{r.name}{f.device_id ? '' : ` (${deviceName(r.device_id)})`}</option>
            ))}
          </FilterSelect>
          <FilterSelect className="py-2 text-sm w-32" value={f.action} onChange={setEv('action')}>
            <option value="">הדלקה וכיבוי</option>
            <option value="on">הדלקה</option>
            <option value="off">כיבוי</option>
          </FilterSelect>
          <FilterSelect className="py-2 text-sm w-32" value={f.source} onChange={setEv('source')}>
            <option value="">כל המקורות</option>
            {Object.entries(SOURCE_HE).map(([v, he]) => <option key={v} value={v}>{he}</option>)}
          </FilterSelect>
          <FilterSelect className="py-2 text-sm w-32" value={f.status} onChange={setEv('status')}>
            <option value="">כל הסטטוסים</option>
            {Object.entries(STATUS_HE).map(([v, he]) => <option key={v} value={v}>{he}</option>)}
          </FilterSelect>
        </div>
        <div className={`flex gap-2 items-center flex-wrap ${cmdOnly ? 'opacity-40 pointer-events-none' : ''}`}>
          <span className="text-muted text-sm">שיחות:</span>
          <Input dir="ltr" className="w-40 py-2 text-sm" placeholder="סינון לפי טלפון" value={f.phone} onChange={setEv('phone')} />
          <FilterSelect className="py-2 text-sm w-36" value={f.outcome} onChange={setEv('outcome')}>
            <option value="">כל התוצאות</option>
            {Object.entries(OUTCOME_HE).map(([v, he]) => <option key={v} value={v}>{he}</option>)}
          </FilterSelect>
        </div>
      </Card>

      <ErrorNote error={error} />
      {items && <p className="text-muted text-sm">{items.length} רשומות{cursor ? '+' : ''}{filtering ? ' (מסונן)' : ''}</p>}

      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-right text-muted border-b border-line">
              <SortTh k="when" sort={sort} className="p-2!">מתי</SortTh><SortTh k="user" sort={sort} className="p-2!">משתמש</SortTh><SortTh k="type" sort={sort} className="p-2!">סוג</SortTh>
              <SortTh k="detail" sort={sort} className="p-2!">פירוט</SortTh><SortTh k="result" sort={sort} className="p-2!">תוצאה</SortTh>
            </tr>
          </thead>
          <tbody>
            {sorted.map((it) => {
              const d = it.data;
              return it.type === 'cmd' ? (
                <tr key={`cmd:${it.id}`} className="border-b border-line last:border-0">
                  <td className="p-2 whitespace-nowrap">{new Date(it.ts).toLocaleString('he-IL')}</td>
                  <td className="p-2">{d.owner_name}</td>
                  <td className="p-2 whitespace-nowrap">💡 פקודה</td>
                  <td className="p-2">
                    <b>{d.relay_name}</b> <span className="text-muted">({d.device_name})</span>
                    {' — '}{d.action === 'on' ? 'הדלקה' : 'כיבוי'} · {SOURCE_HE[d.source] || d.source}
                  </td>
                  <td className="p-2">
                    <Badge ok={d.status === 'acked' && !VERIFY_WARN.has(d.verify)}>{STATUS_HE[d.status] || d.status}{d.fail_reason ? ` (${FAIL_HE[d.fail_reason] || d.fail_reason})` : ''}{VERIFY_HE[d.verify] ? ` · ${VERIFY_HE[d.verify]}` : ''}{d.verify_ma != null ? ` · ${d.verify_ma}mA` : ''}</Badge>
                  </td>
                </tr>
              ) : (
                <tr key={`call:${it.id}`} className="border-b border-line last:border-0">
                  <td className="p-2 whitespace-nowrap">{new Date(it.ts).toLocaleString('he-IL')}</td>
                  <td className="p-2">{d.owner_name || <span className="text-muted">לא מזוהה</span>}</td>
                  <td className="p-2 whitespace-nowrap">📞 שיחה</td>
                  <td className="p-2">
                    <span dir="ltr">{d.phone}</span>
                    {d.menu_path && <span className="block mt-1"><MenuPath path={d.menu_path} /></span>}
                  </td>
                  <td className="p-2">
                    <Badge ok={!['auth_fail', 'abandoned'].includes(d.outcome)}>{OUTCOME_HE[d.outcome] || d.outcome || '—'}</Badge>
                  </td>
                </tr>
              );
            })}
            {items && items.length === 0 && (
              <tr><td colSpan={5} className="p-6 text-center text-muted">לא נמצאו רשומות</td></tr>
            )}
          </tbody>
        </table>
      </Card>

      {sort.sort && items?.length > 0 && <p className="text-muted text-xs">המיון חל על {items.length} הרשומות שנטענו עד כה{cursor ? ' — יש רשומות ישנות יותר שעוד לא נטענו' : ''}.</p>}
      {/* older rows are appended in time order — a column sort would scatter them through the table */}
      {cursor && <Button variant="ghost" className="w-full" disabled={busy} onClick={() => { sort.reset(); load(false); }}>טען עוד</Button>}
    </div>
  );
}
