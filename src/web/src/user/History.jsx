import { useEffect, useMemo, useState } from 'react';
import { api, isImpersonating } from '../api.js';
import { Card, Button, SectionHead, ErrorNote, useAsync, channelColorOf, ChannelDot, VERIFY_HE, VERIFY_WARN, FAIL_HE, RangeFilter, rangeStamps, RANGE_LOG, FilterSelect } from '../ui.jsx';

const EMPTY_CUSTOM = { fromDate: '', fromHour: '', toDate: '', toHour: '' };
import { Lightbulb, X, PhoneCall } from 'lucide-react';

// Mockup .hist rows: icon square · sentence · time at the far edge.
const SOURCE_HE = { ivr: 'דרך הטלפון', web: 'דרך האתר', schedule: 'לפי תזמון', admin: 'על ידי מנהל', whatsapp: 'דרך וואטסאפ', system: 'שחזור אוטומטי אחרי ניתוק' };
const OUTCOME_HE = { command: 'פקודה', schedule: 'תזמון חדש נשמר', status: 'בירור מצב', auth_fail: 'כשל זיהוי', abandoned: 'שיחה נותקה', info: 'שמיעת מידע', voicemail: 'הושארה הודעה', agent: 'שיחה עם נציג', service: 'שירות לקוחות' };

function fmtTime(ts) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  // Calendar days, not 24h blocks — yesterday evening must not read "היום".
  const startOfDay = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const days = Math.round((startOfDay(new Date()) - startOfDay(d)) / 86400000);
  if (days === 0) return `היום ${time}`;
  if (days === 1) return `אתמול ${time}`;
  if (days < 7) return `${d.toLocaleDateString('he-IL', { weekday: 'long' })} ${time}`;
  return `${d.toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' })} ${time}`;
}

function Row({ item, first, colorOf }) {
  const d = item.data;
  const isCmd = item.type === 'cmd';
  const ok = isCmd ? d.status === 'acked' : !['auth_fail', 'abandoned'].includes(d.outcome);
  const icon = isCmd
    ? (ok ? <Lightbulb size={16} className="text-on" /> : <X size={16} className="text-off" />)
    : <PhoneCall size={15} className="text-accent" />;
  const iconBg = isCmd ? (ok ? 'bg-on-bg' : 'bg-off-bg') : 'bg-[#E8F1FE]';
  return (
    <div className={`flex items-center gap-3 px-5 py-[13px] text-sm ${first ? '' : 'border-t border-line'}`}>
      <span className={`w-[30px] h-[30px] rounded-[9px] grid place-items-center shrink-0 ${iconBg}`}>{icon}</span>
      <span className="min-w-0">
        {isCmd ? (
          <>
            {d.relay_id != null && <ChannelDot color={colorOf(d.relay_id)} size={9} className="me-1.5 -mb-px" />}
            <b>{d.relay_name}</b> {d.action === 'on' ? 'הודלק' : 'כובה'} {SOURCE_HE[d.source] || ''}
            {d.status === 'failed' && <span className="text-off"> — נכשל{FAIL_HE[d.fail_reason] ? ` (${FAIL_HE[d.fail_reason]})` : ''}</span>}
            {d.status === 'acked' && VERIFY_HE[d.verify] && (!VERIFY_WARN.has(d.verify) || isImpersonating()) && (
              <span className={VERIFY_WARN.has(d.verify) ? 'text-off' : 'text-muted'}> — {VERIFY_HE[d.verify]}
                {VERIFY_WARN.has(d.verify) && <span className="ms-1 text-[11px] font-medium rounded-full px-1.5 py-px bg-surface2 text-muted align-middle whitespace-nowrap" aria-label="מוצג למנהל בלבד">למנהל בלבד</span>}
              </span>
            )}
          </>
        ) : (
          <>
            שיחה מ־<span dir="ltr">{d.phone}</span> — {OUTCOME_HE[d.outcome] || 'ללא פעולה'}
            {d.menu_path && <small className="block text-muted text-[12px]" dir="ltr">{d.menu_path}</small>}
          </>
        )}
      </span>
      <time className="mr-auto text-muted text-[12.5px] whitespace-nowrap">{fmtTime(item.ts)}</time>
    </div>
  );
}

// `embedded`: rendered as the היסטוריה view inside תוכניות (2026-10-29) — the
// page's own title is skipped, the host page carries the heading and the tabs.
export default function History({ embedded = false } = {}) {
  const [items, setItems] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [done, setDone] = useState(false);
  const [devices, setDevices] = useState([]);
  const { busy, error, run } = useAsync();
  // Channel identity color (shared app-wide assignment — same as the calendar).
  const colorOf = useMemo(() => channelColorOf(devices.filter((d) => d.is_enabled)
    .flatMap((d) => d.relays.filter((r) => r.is_enabled).map((r) => r.id))), [devices]);

  // Filters: one channel, and the kind of entry (calls, or commands by source).
  // Both are server-side — the list is paged, so a client filter would show holes.
  const [relayId, setRelayId] = useState('');
  const [kind, setKind] = useState('');
  const [range, setRange] = useState('all');
  const [custom, setCustom] = useState(EMPTY_CUSTOM);
  const filtering = relayId !== '' || kind !== '' || range !== 'all';
  // Fixed per selection (local preset → UTC stamps, DB is UTC) so "טען עוד"
  // pages the same window a relative preset opened with.
  const stamps = useMemo(() => rangeStamps(range, custom), [range, custom]);
  const channels = devices.filter((d) => d.is_enabled)
    .flatMap((d) => d.relays.filter((r) => r.is_enabled).map((r) => ({ ...r, device_name: d.name })));
  const multiDevice = devices.filter((d) => d.is_enabled).length > 1;

  const load = (reset = false) => run(async () => {
    const q = new URLSearchParams({ limit: '30' });
    if (!reset && cursor) q.set('cursor', cursor);
    if (relayId) q.set('relay_id', relayId);
    if (kind) q.set('kind', kind);
    if (stamps.from) q.set('from', stamps.from);
    if (stamps.to) q.set('to', stamps.to);
    const res = await api.get(`/history?${q}`);
    setItems((prev) => reset ? res.items : [...prev, ...res.items]);
    setCursor(res.next_cursor);
    setDone(!res.next_cursor);
  });
  useEffect(() => { load(true); }, [relayId, kind, range, custom]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { api.get('/devices').then(setDevices).catch(() => {}); }, []);

  return (
    <>
      {!embedded && <SectionHead title="פעילות אחרונה" />}
      {isImpersonating() && (
        <p className="text-xs text-muted -mt-2 mb-2">שורות באדום הן אבחון המד אחרי הפקודה (הממסר נסגר אך המכשיר לא צורך) — הן מוצגות רק למנהל שנכנס בשם הלקוח; הלקוח עצמו לא רואה אותן.</p>
      )}
      <div className="flex gap-2 items-center flex-wrap mb-3">
        <FilterSelect className="py-2 text-sm flex-1 min-w-[10rem]" value={relayId} onChange={(e) => setRelayId(e.target.value)}>
          <option value="">כל הערוצים</option>
          {channels.map((r) => (
            <option key={r.id} value={r.id}>{r.name}{multiDevice ? ` (${r.device_name})` : ''}</option>
          ))}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm flex-1 min-w-[10rem]" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">כל הפעולות</option>
          <option value="cmd">פקודות בלבד</option>
          {Object.entries(SOURCE_HE).map(([v, he]) => <option key={v} value={v}>{he}</option>)}
          <option value="call">שיחות טלפון בלבד</option>
        </FilterSelect>
        <RangeFilter value={range} onChange={setRange} keys={RANGE_LOG} hours className="flex-1 min-w-[10rem]"
          custom={custom} onCustom={(p) => setCustom((c) => ({ ...c, ...p }))} />
        {filtering && <Button variant="ghost" onClick={() => { setRelayId(''); setKind(''); setRange('all'); setCustom(EMPTY_CUSTOM); }}>נקה סינון</Button>}
      </div>
      <ErrorNote error={error} />
      {items.length === 0 && !busy && <Card>{filtering ? 'אין פעילות שמתאימה לסינון.' : 'אין פעילות עדיין.'}</Card>}
      {items.length > 0 && (
        <Card flush>
          {items.map((it, i) => <Row key={`${it.type}:${it.id}`} item={it} first={i === 0} colorOf={colorOf} />)}
        </Card>
      )}
      {!done && items.length > 0 && (
        <Button variant="ghost" className="w-full mt-3" disabled={busy} onClick={() => load(false)}>טען עוד</Button>
      )}
    </>
  );
}
