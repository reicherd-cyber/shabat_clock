// מסד נתונים — every table's row count and footprint, plus the MySQL server's
// vitals (connections, buffer pool, uptime) and this app's pool/memory.
// Filters (search, engine, "with rows only", sort) drive the tiles and the chart
// alike; the size chart sits at the bottom (single hue, direct labels).
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminApi } from '../api.js';
import { Card, Button, Input, ErrorNote, useAsync, niceCeil, Stat, fmtBytes, fmtInt, fmtUptime, fmtWhen, FilterSelect, useSort, SortTh } from '../ui.jsx';

// What each table holds, in Hebrew, and where its data is browsed in the admin.
const TABLES_HE = {
  users: { he: 'לקוחות', to: '/admin/users' },
  user_phones: { he: 'טלפונים של לקוחות', to: '/admin/users' },
  user_emails: { he: 'אימיילים של לקוחות', to: '/admin/users' },
  devices: { he: 'מכשירים', to: '/admin/devices' },
  prepared_devices: { he: 'מכשירים מוכנים להתקנה', to: '/admin/devices/inventory' },
  installer_tokens: { he: 'קובצי התקנה', to: '/admin/devices/installers' },
  relays: { he: 'ערוצים (ממסרים)', to: '/admin/devices' },
  schedules: { he: 'תזמונים', to: '/admin/schedules' },
  schedule_executions: { he: 'ביצועי תזמונים', to: '/admin/history' },
  commands: { he: 'פקודות', to: '/admin/commands' },
  call_logs: { he: 'יומני שיחות', to: '/admin/call-logs' },
  nlu_usage: { he: 'שימוש בפקודות קוליות', to: '/admin/voice-costs' },
  voice_rates: { he: 'תעריפי קול', to: '/admin/voice-costs' },
  audit_log: { he: 'יומן פעולות', to: '/admin/audit' },
  device_events: { he: 'אירועי מכשירים', to: '/admin/health' },
  auth_failures: { he: 'כשלי זיהוי', to: '/admin/call-logs' },
  otp_codes: { he: 'קודי כניסה חד־פעמיים' },
  support_messages: { he: 'פניות תמיכה', to: '/admin/support' },
  support_replies: { he: 'תגובות לפניות', to: '/admin/support' },
  whatsapp_messages: { he: 'הודעות וואטסאפ', to: '/admin/whatsapp' },
  whatsapp_sessions: { he: 'שיחות וואטסאפ (מצב)', to: '/admin/whatsapp' },
  admins: { he: 'מנהלים', to: '/admin/admins' },
  admin_tasks: { he: 'משימות', to: '/admin/tasks' },
  settings: { he: 'הגדרות מערכת', to: '/admin/settings' },
  finance_entries: { he: 'הכנסות והוצאות', to: '/admin/finance' },
  crm_leads: { he: 'לידים', to: '/admin/crm' },
  crm_orders: { he: 'הזמנות', to: '/admin/crm' },
  crm_payments: { he: 'תשלומים', to: '/admin/crm' },
  schema_migrations: { he: 'גרסאות סכמה' },
};

const SORTS = {
  size: { label: 'לפי גודל', key: (t) => t.data_bytes + t.index_bytes },
  rows: { label: 'לפי שורות', key: (t) => t.rows },
  name: { label: 'לפי שם', key: (t) => t.name, asc: true },
  updated: { label: 'לפי עדכון אחרון', key: (t) => (t.updated_at ? new Date(t.updated_at).getTime() : 0) },
  index: { label: 'לפי אינדקסים', key: (t) => t.index_bytes },
};

// Horizontal size bars, single hue; data + index stacked with a 2px gap so the
// index share reads without a second color (index is the lighter tint).
function SizeChart({ tables }) {
  const top = [...tables].sort((a, b) => (b.data_bytes + b.index_bytes) - (a.data_bytes + a.index_bytes)).slice(0, 12);
  if (!top.length) return null;
  const max = niceCeil(Math.max(1, ...top.map((t) => t.data_bytes + t.index_bytes)), 1024);
  return (
    <div className="space-y-2">
      {top.map((t) => {
        const total = t.data_bytes + t.index_bytes;
        const dataW = (t.data_bytes / max) * 100;
        const idxW = (t.index_bytes / max) * 100;
        return (
          <div key={t.name} className="flex items-center gap-2 text-sm" title={`${t.name}: נתונים ${fmtBytes(t.data_bytes)} · אינדקסים ${fmtBytes(t.index_bytes)}`}>
            <span className="w-36 truncate shrink-0">{TABLES_HE[t.name]?.he || t.name}</span>
            <div className="flex-1 h-4 flex items-center gap-[2px]" dir="ltr">
              <div className="h-4 rounded-l-[4px]" style={{ width: `${Math.max(0.5, dataW)}%`, background: '#2a78d6' }} />
              {t.index_bytes > 0 && <div className="h-4 rounded-r-[4px]" style={{ width: `${Math.max(0.5, idxW)}%`, background: '#9cc3f0' }} />}
            </div>
            <span className="text-ink w-20 text-left shrink-0 tabular-nums" dir="ltr">{fmtBytes(total)}</span>
          </div>
        );
      })}
      <div className="flex gap-4 text-xs text-muted pt-1">
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: '#2a78d6' }} />נתונים</span>
        <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: '#9cc3f0' }} />אינדקסים</span>
      </div>
    </div>
  );
}

export default function Database() {
  const [d, setD] = useState(null);
  const [exact, setExact] = useState(false);
  const [q, setQ] = useState('');
  const [engine, setEngine] = useState('');
  const [nonEmpty, setNonEmpty] = useState(false);
  const [sort, setSort] = useState('size');
  const [tick, setTick] = useState(0);
  const { busy, error, run } = useAsync();

  useEffect(() => {
    // A slow exact-count response must not land over a newer estimate request.
    let live = true;
    run(async () => { const res = await adminApi.get(`/db${exact ? '?exact=1' : ''}`); if (live) setD(res); }).catch(() => {});
    return () => { live = false; };
  }, [exact, tick]);

  const engines = useMemo(() => [...new Set((d?.tables || []).map((t) => t.engine).filter(Boolean))], [d]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const list = (d?.tables || []).filter((t) =>
      (!s || t.name.toLowerCase().includes(s) || (TABLES_HE[t.name]?.he || '').includes(s))
      && (!engine || t.engine === engine)
      && (!nonEmpty || t.rows > 0));
    const { key, asc } = SORTS[sort] || SORTS.size;
    return list.sort((a, b) => {
      const x = key(a), y = key(b);
      const c = typeof x === 'string' ? x.localeCompare(y) : x - y;
      return asc ? c : -c;
    });
  }, [d, q, engine, nonEmpty, sort]);
  const filtering = q || engine || nonEmpty;
  // A click on a column header sorts the table by that column, overriding the sort list;
  // choosing from the list again clears the column sort — one order at a time.
  const col = useSort();
  const tableRows = col.apply(shown, {
    name: (t) => TABLES_HE[t.name]?.he || t.name, rows: (t) => t.rows, data: (t) => t.data_bytes, index: (t) => t.index_bytes,
    total: (t) => t.data_bytes + t.index_bytes, per_row: (t) => (t.rows ? (t.data_bytes + t.index_bytes) / t.rows : null),
    columns: (t) => t.columns, auto: (t) => t.auto_increment, updated: (t) => (t.updated_at ? new Date(t.updated_at).getTime() : null),
  });

  const sum = (k) => shown.reduce((n, t) => n + (t[k] || 0), 0);
  const rows = sum('rows'), data = sum('data_bytes'), index = sum('index_bytes'), free = sum('free_bytes');
  const sv = d?.server;
  const pl = d?.pool;
  const poolUse = pl && pl.open != null && pl.idle != null ? `${pl.open - pl.idle}/${pl.limit ?? '?'}` : '—';
  const exactAll = d?.tables.length > 0 && d.tables.every((t) => t.rows_exact);
  const exactSome = d?.tables.some((t) => t.rows_exact);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="font-bold text-xl">מסד נתונים</h2>
          <p className="text-muted text-sm mt-0.5">
            {d ? <>סכמה <span dir="ltr" className="code-chip">{d.db}</span> · MySQL {sv?.version} · נדגם {fmtWhen(d.at)}</> : 'טוען…'}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-sm flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={exact} onChange={(e) => setExact(e.target.checked)} />
            ספירה מדויקת
            <span className="text-muted text-xs">(סורק כל טבלה)</span>
          </label>
          <Button variant="ghost" disabled={busy} onClick={() => setTick((n) => n + 1)}>{busy ? 'טוען…' : 'רענן'}</Button>
        </div>
      </div>
      <ErrorNote error={error} />

      {/* server + app vitals */}
      {sv && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3">
          {/* Counters since server start (questions, slow, aborted) are history, not state — no color on them. */}
          <Stat label="חיבורים פתוחים" value={sv.max_connections > 0 ? `${sv.threads_connected}/${sv.max_connections}` : fmtInt(sv.threads_connected)}
            sub={`שיא ${sv.max_used_connections} · פעילים ${sv.threads_running}`}
            ok={sv.max_connections > 0 ? sv.threads_connected < sv.max_connections * 0.8 : undefined} />
          <Stat label="מאגר חיבורים (אפליקציה)" value={poolUse} sub={pl?.waiting ? `${pl.waiting} ממתינים` : 'אין המתנה'} ok={pl?.waiting ? false : undefined} />
          <Stat label="זיכרון InnoDB" value={fmtBytes(sv.buffer_pool_data_bytes)} sub={`מתוך ${fmtBytes(sv.buffer_pool_bytes)} · ${fmtBytes(sv.buffer_pool_dirty_bytes)} ממתין לכתיבה`}
            ok={sv.buffer_pool_bytes ? sv.buffer_pool_data_bytes < sv.buffer_pool_bytes * 0.9 : undefined} />
          <Stat label="שאילתות מאז העלייה" value={fmtInt(sv.questions)} sub={`${fmtInt(sv.slow_queries)} איטיות · ${fmtInt(sv.aborted_connects)} חיבורים שנכשלו`} />
          <Stat label="תעבורה" value={fmtBytes(sv.bytes_sent)} sub={`נשלח · התקבל ${fmtBytes(sv.bytes_received)}`} />
          <Stat label="זמן פעילות DB" value={fmtUptime(sv.uptime_s)} sub={`אפליקציה ${fmtUptime(d.app.uptime_s)} · ${fmtBytes(d.app.heap_used)} heap`} />
        </div>
      )}

      {/* filters */}
      <Card className="flex flex-wrap items-center gap-2 !py-3 !overflow-visible">
        <Input className="w-48 !py-2 text-sm" placeholder="חיפוש טבלה…" value={q} onChange={(e) => setQ(e.target.value)} />
        {engines.length > 1 && (
          <FilterSelect className="text-sm !py-2" value={engine} onChange={(e) => setEngine(e.target.value)}>
            <option value="">כל המנועים</option>
            {engines.map((en) => <option key={en} value={en}>{en}</option>)}
          </FilterSelect>
        )}
        <FilterSelect className="text-sm !py-2" value={sort} onChange={(e) => { setSort(e.target.value); col.reset(); }}>
          {Object.entries(SORTS).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
        </FilterSelect>
        <label className="text-sm flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={nonEmpty} onChange={(e) => setNonEmpty(e.target.checked)} />רק טבלאות עם נתונים
        </label>
        {filtering && <Button variant="ghost" className="text-sm" onClick={() => { setQ(''); setEngine(''); setNonEmpty(false); }}>נקה סינון</Button>}
      </Card>

      {/* table totals (follow the filter) */}
      {d && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3">
          <Stat label="טבלאות" value={fmtInt(shown.length)} sub={filtering ? `מתוך ${d.tables.length}` : undefined} />
          <Stat label={exactAll ? 'שורות (מדויק)' : exactSome ? 'שורות (מדויק חלקית)' : 'שורות (הערכה)'} value={fmtInt(rows)}
            sub={exact && !exactAll ? 'טבלאות שחרגו מהזמן נשארו בהערכה (≈)' : undefined} />
          <Stat label="נתונים" value={fmtBytes(data)} />
          <Stat label="אינדקסים" value={fmtBytes(index)} sub={data ? `${Math.round((index / (data + index)) * 100)}% מהנפח` : undefined} />
          <Stat label="סה״כ נפח" value={fmtBytes(data + index)} sub={free ? `${fmtBytes(free)} פנוי בקבצים` : undefined} />
        </div>
      )}

      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-right text-muted border-b border-line">
              <SortTh k="name" sort={col} className="p-2!">טבלה</SortTh>
              <SortTh k="rows" sort={col} className="p-2!">שורות</SortTh>
              <SortTh k="data" sort={col} className="p-2!">נתונים</SortTh>
              <SortTh k="index" sort={col} className="p-2!">אינדקסים</SortTh>
              <SortTh k="total" sort={col} className="p-2!">סה״כ</SortTh>
              <SortTh k="per_row" sort={col} className="p-2!">לשורה</SortTh>
              <SortTh k="columns" sort={col} className="p-2! whitespace-normal!" title="מיון לפי מספר העמודות">עמודות / אינדקסים</SortTh>
              <SortTh k="auto" sort={col} className="p-2!">מזהה הבא</SortTh>
              <SortTh k="updated" sort={col} className="p-2!">עודכן</SortTh>
            </tr>
          </thead>
          <tbody>
            {tableRows.map((t) => {
              const meta = TABLES_HE[t.name];
              const total = t.data_bytes + t.index_bytes;
              return (
                <tr key={t.name} className="border-b border-line last:border-0">
                  <td className="p-2">
                    {meta?.to
                      ? <Link to={meta.to} className="font-semibold text-accent-dk hover:underline">{meta.he}</Link>
                      : <span className="font-semibold">{meta?.he || t.name}</span>}
                    <div className="text-muted text-xs" dir="ltr">{t.name}{t.engine && t.engine !== 'InnoDB' ? ` · ${t.engine}` : ''}</div>
                  </td>
                  <td className="p-2 tabular-nums whitespace-nowrap">{fmtInt(t.rows)}{!t.rows_exact && t.rows > 0 && <span className="text-muted" title="הערכת InnoDB — סמנו ספירה מדויקת">≈</span>}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap" dir="ltr">{fmtBytes(t.data_bytes)}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap" dir="ltr">{fmtBytes(t.index_bytes)}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap font-medium" dir="ltr">{fmtBytes(total)}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap text-muted" dir="ltr">{t.rows ? fmtBytes(Math.round(total / t.rows)) : '—'}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap text-muted">{t.columns} / {t.indexes}</td>
                  <td className="p-2 tabular-nums whitespace-nowrap text-muted">{t.auto_increment == null ? '—' : fmtInt(t.auto_increment)}</td>
                  <td className="p-2 whitespace-nowrap text-muted text-xs">{fmtWhen(t.updated_at)}</td>
                </tr>
              );
            })}
            {d && shown.length === 0 && <tr><td className="p-4 text-muted text-center" colSpan={9}>אין טבלאות שמתאימות לסינון.</td></tr>}
          </tbody>
        </table>
      </Card>
      {d && <p className="text-muted text-xs">"עודכן" הוא זמן הכתיבה האחרונה שה־InnoDB זוכר מאז עליית השרת — ריק = לא נכתב מאז. "מזהה הבא" הוא ערך ה־AUTO_INCREMENT הבא; הפער ממספר השורות משקף מחיקות.</p>}

      {shown.length > 0 && (
        <Card>
          <h3 className="font-serif font-bold text-lg mb-3">הטבלאות הגדולות{filtering ? ' (מסונן)' : ''}</h3>
          <SizeChart tables={shown} />
        </Card>
      )}
    </div>
  );
}
