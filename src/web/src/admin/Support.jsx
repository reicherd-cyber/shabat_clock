import { useEffect, useRef, useState } from 'react';
import { adminApi, tokens } from '../api.js';
import { Card, Button, Input, Modal, ErrorNote, useAsync, SectionHead, RangeFilter, rangeStamps, RANGE_LOG, FilterSelect } from '../ui.jsx';
import { MessageSquare, MessageCircle, Send, Phone, PhoneOff, Inbox, Bot, BarChart3, Sparkles, RefreshCw, ChevronDown } from 'lucide-react';
import HelpChats from './HelpChats.jsx';
import DeskStats from './DeskStats.jsx';
import { CallButton } from './CallButton.jsx';
import { CallRecordings } from './CallRecordings.jsx';

// פניות תמיכה: תיבת ההודעות שמשתמשים שולחים ממרכז העזרה. סטטוסים רכים והפיכים
// (חדשה ↔ נקראה ↔ טופלה) — לעולם לא מחיקה. פתיחת פנייה חדשה מסמנת אותה כנקראה
// אוטומטית (וזה מה שמוריד אותה ממונה ה"כדור" בתפריט).
// כל פנייה היא שיחה: המנהל עונה מתוך המודל (צ'אט), המשתמש רואה ועונה ב-/help;
// תשובת משתמש מחזירה את הפנייה ל"חדשה" — כך היא חוזרת לתור ולמונה.

const STATUS = {
  new: { label: 'חדשה', cls: 'bg-[#FDE8E8] text-[#B42318]' },
  read: { label: 'נקראה', cls: 'bg-[#FEF4D6] text-[#B45309]' },
  closed: { label: 'טופלה', cls: 'bg-[#E7F6EC] text-[#006e00]' },
};
const TOPIC_LABELS = {
  device_offline: 'מכשיר מנותק', schedule: 'תזמון', login: 'התחברות',
  phone: 'מענה קולי', app: 'שימוש באפליקציה', other: 'אחר',
  // הודעות קוליות מתפריט המכירות (מתקשר לא רשום): 1 = מתעניין בהזמנה, 2 = הזמנה בתהליך
  order: 'מתעניין בהזמנה', order_status: 'הזמנה בתהליך',
  // מוקד השירות הממוספר (serviceMenu.js)
  feature: 'בקשה לשיפור', agent: 'נציג', info: 'מידע', service_other: 'שירות — אחר',
};
const fmtTs = (ts) => new Date(ts).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' });
// פנייה טלפונית אין לה משתמש — מציגים את המספר (או "מספר חסוי") במקום שם.
const isPhone = (m) => m?.source === 'phone';
const isWa = (m) => m?.source === 'whatsapp';
// Israeli local form → 972…; a foreign sender already carries its country code.
const waDigits = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.startsWith('0') ? `972${d.slice(1)}` : d; };
const nameOf = (m) => (isPhone(m) || (isWa(m) && !m.user_name) ? (m.phone || 'מספר חסוי') : (m?.user_name || '—'));

// הרשימה מקופלת לפי פונה: כל הפניות של אותו חשבון לקוח, או של אותו מספר טלפון
// (מתקשר לא רשום), הן שורה אחת עם מספר הפניות ומספר החדשות; לחיצה פורשת אותן.
// פנייה בלי חשבון ובלי מספר (מספר חסוי) נשארת שורה בפני עצמה. הסדר נשמר: קבוצה
// יושבת במקום של הפנייה האחרונה שלה (השורות מגיעות מהחדשה לישנה). Pure.
const groupKey = (m) => {
  if (m.user_id) return `u${m.user_id}`;
  const d = String(m.phone || '').replace(/\D/g, '');
  return d ? `p${d.startsWith('972') ? `0${d.slice(3)}` : d}` : `m${m.id}`;
};
export function groupTickets(rows) {
  const byKey = new Map();
  const groups = [];
  for (const m of rows || []) {
    const key = groupKey(m);
    let g = byKey.get(key);
    if (!g) { g = { key, rows: [] }; byKey.set(key, g); groups.push(g); }
    g.rows.push(m);
  }
  for (const g of groups) {
    g.newCount = g.rows.filter((m) => m.status === 'new').length;
    // הסטטוס של הקבוצה = הדחוף ביותר שבה
    g.status = g.newCount ? 'new' : g.rows.some((m) => m.status === 'read') ? 'read' : 'closed';
    // מה ששורה בודדת מראה ואסור שייעלם בקיפול: לקוח שענה ומחכה לתשובה, וניתוק ללא הודעה
    g.waiting = g.rows.filter((m) => m.reply_count > 0 && m.last_sender === 'user').length;
    g.hangups = g.rows.filter((m) => m.voicemail_hangup).length;
    // קבוצה של חשבון לקוח נקראת בשם הלקוח, גם כשהפנייה האחרונה שלו היא הודעה קולית
    g.named = g.rows.find((m) => m.user_name) || null;
    g.name = g.named ? g.named.user_name : nameOf(g.rows[0]);
    g.sources = [...new Set(g.rows.map((m) => m.source))];
  }
  return groups;
}

// נגן להודעה קולית: הקובץ נשלף דרך השרת עם כותרת ההרשאה (לא <audio src> ישיר),
// כמו בדף ההקלטות. עד שההעתקה מימות הסתיימה השרת מחזיר 404 — מציעים לנסות שוב.
// מתקשר שניתק לפני שהשאיר הודעה (hungUp) — אין הקלטה שתגיע אי פעם: מציגים זאת
// במפורש ובלי כפתור "נסה שוב" (נסיון אחד עדיין נעשה, למקרה הנדיר שהקובץ כן נשמר).
function VoicePlayer({ id, hungUp = false }) {
  const [url, setUrl] = useState(null);
  const [state, setState] = useState('loading'); // loading | ready | missing | hungup | error
  const load = async () => {
    setState('loading');
    try {
      const res = await fetch(`/api/v1/admin/support/${id}/audio`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
      if (res.status === 404) {
        // the server says which 404 this is (VOICEMAIL_HANGUP vs not-yet); the row flag is the fallback
        const code = await res.json().then((b) => b?.error?.code).catch(() => null);
        setState(code === 'VOICEMAIL_HANGUP' || (code == null && hungUp) ? 'hungup' : 'missing');
        return;
      }
      if (!res.ok) throw new Error();
      setUrl(URL.createObjectURL(await res.blob()));
      setState('ready');
    } catch { setState('error'); }
  };
  useEffect(() => { load(); return () => { if (url) URL.revokeObjectURL(url); }; }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (state === 'ready') return <audio controls src={url} className="w-full" preload="metadata" />;
  if (state === 'hungup') {
    return (
      <div className="flex items-start gap-2 text-sm">
        <PhoneOff size={16} className="shrink-0 mt-0.5 text-[#e11d48]" aria-hidden />
        <span>המתקשר ניתק לפני שהשאיר הודעה — אין הקלטה. יש לחזור אליו בטלפון.</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 text-sm text-muted">
      <span>{state === 'loading' ? 'טוען הקלטה…' : state === 'missing' ? 'ההקלטה עדיין לא התקבלה מימות המשיח (בדרך כלל תוך דקה)' : 'טעינת ההקלטה נכשלה'}</span>
      {state !== 'loading' && <Button variant="ghost" className="!px-2 !py-1 text-xs" onClick={load}>נסה שוב</Button>}
    </div>
  );
}

// בועת צ'אט: המשתמש בצד ההתחלה (ימין ב-RTL), הצוות בצד הסוף ובכחול.
function ChatBubble({ who, name, ts, seen, children }) {
  const admin = who === 'admin';
  return (
    <div className={`max-w-[85%] ${admin ? 'self-end' : 'self-start'}`}>
      <div className={`rounded-[12px] px-3 py-2 whitespace-pre-wrap leading-relaxed text-sm ${admin ? 'bg-[#E4EFFE] text-ink' : 'bg-surface2 border border-line'}`}>
        {children}
      </div>
      <div className={`text-[11px] text-muted mt-0.5 px-1 flex gap-2 ${admin ? 'justify-end' : ''}`}>
        <span>{name}</span>
        <span dir="ltr">{fmtTs(ts)}</span>
        {admin && <span title={seen ? `נקרא ${fmtTs(seen)}` : 'טרם נקרא'}>{seen ? '✓✓' : '✓'}</span>}
      </div>
    </div>
  );
}

// Two tabs on one page: the inbox (tickets a person must answer) and the
// bot's own conversations (questions it answered or declined on the site /
// WhatsApp — read-only, nothing to do there, but it is where "what did the bot
// tell this customer?" is answered). ?tab=bot deep-links the second one.
const TABS = [
  { key: 'inbox', label: 'פניות', Icon: Inbox },
  { key: 'bot', label: 'שיחות עם הבוט', Icon: Bot },
  { key: 'desk', label: 'מספרי המוקד', Icon: BarChart3 },
];

export function SupportInbox() {
  const [tab, setTab] = useState(() => (new URLSearchParams(window.location.search).get('tab') === 'bot' ? 'bot' : 'inbox'));
  const [data, setData] = useState(null); // { rows, counts }
  const [fStatus, setFStatus] = useState('');
  const [fSource, setFSource] = useState(''); // '' | web | phone
  const [period, setPeriod] = useState('all');
  const EMPTY_CUSTOM = { fromDate: '', fromHour: '', toDate: '', toHour: '' };
  const [custom, setCustom] = useState(EMPTY_CUSTOM);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(null); // the row shown in the modal
  const [unfolded, setUnfolded] = useState(() => new Set()); // keys of the groups shown in full
  const toggleGroup = (key) => setUnfolded((cur) => { const next = new Set(cur); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const [thread, setThread] = useState(null); // replies of the open row (null = loading)
  const [reply, setReply] = useState('');
  const [confirmClose, setConfirmClose] = useState(null); // row pending "טופלה" confirm
  // עוזר לנציג (phase 4): summary / urgency / facts / a suggested reply for the open
  // ticket — computed once per ticket on the server, out of the customer's path.
  const [enrich, setEnrich] = useState(null); // undefined = loading, null = none, object = result
  const [enriching, setEnriching] = useState(false);
  const loadEnrich = async (id, force = false) => {
    setEnriching(true); setEnrich(undefined);
    try {
      const r = await adminApi.post(`/support/${id}/enrich${force ? '?force=1' : ''}`, {});
      setEnrich(r.enrichment || null);
    } catch (e) { setEnrich(null); setError(e); } finally { setEnriching(false); }
  };
  const threadEnd = useRef(null);
  const { busy, error, run, setError } = useAsync();

  const refresh = async () => {
    const p = new URLSearchParams();
    if (fStatus) p.set('status', fStatus);
    if (fSource) p.set('source', fSource);
    if (search.trim()) p.set('q', search.trim());
    const b = rangeStamps(period, custom);
    if (b.from) p.set('from', b.from);
    if (b.to) p.set('to', b.to);
    setData(await adminApi.get(`/support${p.toString() ? `?${p}` : ''}`));
  };
  useEffect(() => {
    const t = setTimeout(() => { refresh().catch(setError); }, search ? 400 : 0);
    return () => clearTimeout(t);
  }, [fStatus, fSource, period, custom, search]); // eslint-disable-line react-hooks/exhaustive-deps

  const setStatus = (row, status) => run(async () => {
    await adminApi.patch(`/support/${row.id}`, { status });
    window.dispatchEvent(new Event('support-count-changed'));
    await refresh();
    setOpen((o) => (o && o.id === row.id ? { ...o, status } : o));
  }).catch(() => {});

  const loadThread = async (id) => {
    const r = await adminApi.get(`/support/${id}/replies`);
    setThread(r.rows);
  };

  // פתיחת פנייה חדשה = נקראה, בלי לשאול — זו בדיוק משמעות הפתיחה.
  const openRow = (row) => {
    setOpen(row);
    setThread(null);
    setReply('');
    loadThread(row.id).catch(setError);
    if (!isPhone(row)) loadEnrich(row.id); else setEnrich(null);
    if (row.status === 'new') setStatus(row, 'read');
  };

  // שליחת תשובה: מצטרפת לשיחה, המשתמש מקבל מייל; פנייה חדשה הופכת לנקראה.
  const sendReply = () => {
    const body = reply.trim();
    if (!body || !open) return;
    run(async () => {
      const r = await adminApi.post(`/support/${open.id}/replies`, { body });
      setReply('');
      await loadThread(open.id);
      if (r.status !== open.status) {
        setOpen((o) => (o ? { ...o, status: r.status } : o));
        window.dispatchEvent(new Event('support-count-changed'));
      }
      await refresh();
    }).catch(() => {});
  };

  // גלילה לסוף השיחה כשנטענת / כשנוספת תשובה.
  useEffect(() => { threadEnd.current?.scrollIntoView({ block: 'nearest' }); }, [thread]);

  const counts = data?.counts || {};
  const filtering = fStatus || fSource || search || period !== 'all';
  const transcript = open?.transcript ? (() => { try { return JSON.parse(open.transcript); } catch { return []; } })() : [];

  // שורת פנייה אחת — ברשימה עצמה, או (nested) בתוך קבוצה פרושה.
  const ticketRow = (m, nested = false) => (
    <div key={m.id} onClick={() => openRow(m)}
      className={`flex items-center gap-3 py-3 border-b border-line last:border-b-0 cursor-pointer hover:bg-surface2/50 ${nested ? 'ps-8 pe-4' : 'px-4'}`}>
      <span className={`text-xs font-medium rounded-full px-2 py-0.5 shrink-0 ${STATUS[m.status].cls}`}>{STATUS[m.status].label}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          {isPhone(m) && (m.voicemail_hangup
            ? <PhoneOff size={13} className="shrink-0 self-center text-[#e11d48]" aria-label="ניתק ללא הודעה" />
            : <Phone size={13} className="shrink-0 self-center text-accent" aria-label="הודעה קולית" />)}
          {isWa(m) && <MessageCircle size={13} className="shrink-0 self-center text-[#25d366]" aria-label="וואטסאפ" />}
          <span className={`truncate ${m.status === 'new' ? 'font-bold' : 'font-medium'}`} dir={isPhone(m) ? 'ltr' : undefined}>{nameOf(m)}</span>
          {m.topic && <span className="text-xs text-muted shrink-0">{TOPIC_LABELS[m.topic] || m.topic}</span>}
        </div>
        <div className="text-sm text-muted truncate">{m.body}</div>
      </div>
      {m.reply_count > 0 && (
        <span className={`flex items-center gap-1 text-xs shrink-0 ${m.last_sender === 'user' ? 'text-[#B42318] font-medium' : 'text-muted'}`}
          title={m.last_sender === 'user' ? 'המשתמש ענה — ממתין לתשובה' : 'נענתה'}>
          <MessageSquare size={13} />{m.reply_count}
        </span>
      )}
      <span className="text-xs text-muted shrink-0" dir="ltr">{fmtTs(m.last_reply_at || m.created_at)}</span>
    </div>
  );

  return (
    <div className="space-y-4">
      <SectionHead title="פניות תמיכה" />
      <div className="flex gap-1 border-b border-line" role="tablist">
        {TABS.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={tab === t.key}
            className={`inline-flex items-center gap-1 px-3 py-2 text-sm -mb-px border-b-2 ${tab === t.key ? 'border-accent font-bold' : 'border-transparent text-muted hover:text-ink'}`}
            onClick={() => setTab(t.key)}>
            <t.Icon size={15} />{t.label}
          </button>
        ))}
      </div>
      {tab === 'bot' && <HelpChats />}
      {tab === 'desk' && <DeskStats />}
      {tab === 'inbox' && <>

      {/* מונים — לחיצים, מסננים את הרשימה */}
      <div className="grid grid-cols-3 gap-3">
        {Object.entries(STATUS).map(([k, s]) => (
          <Card key={k} className={`cursor-pointer text-center ${fStatus === k ? 'border-accent' : ''}`}
            onClick={() => setFStatus(fStatus === k ? '' : k)} role="button">
            <div className="text-2xl font-bold">{counts[k] || 0}</div>
            <div className={`inline-block text-xs font-medium rounded-full px-2 py-0.5 mt-1 ${s.cls}`}>{s.label}</div>
          </Card>
        ))}
      </div>

      {/* סינון */}
      <div className="flex gap-2 flex-wrap items-center">
        <FilterSelect className="py-2 text-sm w-32" value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">כל הסטטוסים</option>
          {Object.entries(STATUS).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-36" value={fSource} onChange={(e) => setFSource(e.target.value)}>
          <option value="">מכל הערוצים</option>
          <option value="web">מהאתר</option>
          <option value="phone">הודעות קוליות</option>
          <option value="whatsapp">וואטסאפ</option>
        </FilterSelect>
        <RangeFilter value={period} onChange={setPeriod} keys={RANGE_LOG} className="w-40" hours
          custom={custom} onCustom={(p) => setCustom((c) => ({ ...c, ...p }))} />
        <Input className="w-56 py-2 text-sm" placeholder="חיפוש: תוכן, שם או טלפון…"
          value={search} onChange={(e) => setSearch(e.target.value)} />
        {filtering && (
          <Button variant="ghost" className="text-sm" onClick={() => { setFStatus(''); setFSource(''); setPeriod('all'); setCustom(EMPTY_CUSTOM); setSearch(''); }}>נקה סינון</Button>
        )}
      </div>
      <ErrorNote error={error} />

      {/* רשימה */}
      <Card flush>
        {data == null ? (
          <p className="text-muted p-8 text-center">טוען…</p>
        ) : data.rows.length === 0 ? (
          <p className="text-muted p-8 text-center">אין פניות{filtering ? ' בסינון הנוכחי' : ''} 🎉</p>
        ) : (
          groupTickets(data.rows).map((g) => (g.rows.length === 1 ? ticketRow(g.rows[0]) : (
            <div key={g.key} className="border-b border-line last:border-b-0">
              <div onClick={() => toggleGroup(g.key)} role="button" aria-expanded={unfolded.has(g.key)}
                className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-surface2/50">
                <span className={`text-xs font-medium rounded-full px-2 py-0.5 shrink-0 ${STATUS[g.status].cls}`}>{STATUS[g.status].label}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2 flex-wrap">
                    {g.sources.includes('phone') && <Phone size={13} className="shrink-0 self-center text-accent" aria-label="הודעות קוליות" />}
                    {g.sources.includes('whatsapp') && <MessageCircle size={13} className="shrink-0 self-center text-[#25d366]" aria-label="וואטסאפ" />}
                    <span className={`truncate ${g.newCount ? 'font-bold' : 'font-medium'}`} dir={g.named ? undefined : 'ltr'}>{g.name}</span>
                    <span className="text-xs text-muted shrink-0">{g.rows.length} פניות</span>
                    {g.newCount > 0 && <span className="text-xs font-bold rounded-full px-2 py-0.5 shrink-0 bg-[#B42318] text-white">{g.newCount} {g.newCount === 1 ? 'חדשה' : 'חדשות'}</span>}
                    {g.waiting > 0 && (
                      <span className="flex items-center gap-1 text-xs font-medium shrink-0 text-[#B42318]" title="הלקוח ענה — ממתין לתשובה">
                        <MessageSquare size={13} />{g.waiting === 1 ? 'ממתין לתשובה' : `${g.waiting} ממתינות לתשובה`}
                      </span>
                    )}
                    {g.hangups > 0 && (
                      <span className="flex items-center gap-1 text-xs shrink-0 text-[#e11d48]" title="ניתק לפני שהשאיר הודעה">
                        <PhoneOff size={13} />{g.hangups}
                      </span>
                    )}
                  </div>
                  <div className="text-sm text-muted truncate">{g.rows[0].body}</div>
                </div>
                <span className="text-xs text-muted shrink-0" dir="ltr">{fmtTs(g.rows[0].last_reply_at || g.rows[0].created_at)}</span>
                <ChevronDown size={16} className={`shrink-0 text-muted transition-transform ${unfolded.has(g.key) ? 'rotate-180' : ''}`} aria-hidden="true" />
              </div>
              {unfolded.has(g.key) && <div className="bg-surface2/30 border-t border-line">{g.rows.map((m) => ticketRow(m, true))}</div>}
            </div>
          )))
        )}
      </Card>

      {/* פנייה מלאה */}
      <Modal open={!!open} onClose={() => setOpen(null)} title={open ? `פנייה #${open.id} — ${nameOf(open)}` : ''}>
        {open && (
          <div className="space-y-4">
            <div className="text-sm text-muted flex flex-wrap gap-x-4 gap-y-1">
              {isPhone(open) ? (
                open.phone
                  ? <a dir="ltr" className="text-accent hover:underline" href={`tel:${open.phone}`}>{open.phone}</a>
                  : <span>מספר חסוי</span>
              ) : (
                <>
                  <span dir="ltr">{open.user_phone || '—'}</span>
                  <span dir="ltr">{open.user_email || '—'}</span>
                </>
              )}
              {open.topic && <span>נושא: {TOPIC_LABELS[open.topic] || open.topic}</span>}
              {isPhone(open) && <span>{open.topic === 'agent'
                ? (open.voicemail_hangup ? 'ביקש נציג בטלפון, לא נענה, וניתק לפני שהשאיר הודעה' : 'הודעה קולית לנציג (העברת השיחה לא נענתה)')
                : (open.voicemail_hangup ? 'התקשר לתפריט המכירות וניתק לפני שהשאיר הודעה' : 'הודעה קולית מתפריט המכירות')}</span>}
              {isWa(open) && <span className="flex items-center gap-1"><MessageCircle size={13} className="text-[#25d366]" />פנייה מוואטסאפ{open.phone ? <> · <a dir="ltr" className="text-accent hover:underline" href={`https://wa.me/${waDigits(open.phone)}`} target="_blank" rel="noreferrer">{open.phone}</a></> : null}</span>}
            </div>

            {/* הודעה קולית — הנגן מעל השיחה, ולחיצה לחזור אליו ישירות מהמערכת */}
            {isPhone(open) && (
              <div className="border border-line rounded-[10px] bg-surface2/50 px-3 py-2 space-y-2">
                <VoicePlayer id={open.id} hungUp={!!open.voicemail_hangup} />
                {open.phone && (
                  <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-line">
                    <CallButton phones={open.phone} className="text-sm !py-1.5" label="חזור אליו מהמערכת" />
                    <span className="text-xs text-muted">מחייג ללקוח מהמערכת — הלקוח רואה את מספר זמנא</span>
                  </div>
                )}
                {open.phone && <CallRecordings phones={open.phone} />}
              </div>
            )}

            {/* עוזר לנציג: מה שהמערכת כבר יודעת + טיוטה — הנציג שולח, לא המודל */}
            {!isPhone(open) && (
              <div className="border border-line rounded-[10px] bg-surface2/50 px-3 py-2 text-sm space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold inline-flex items-center gap-1.5"><Sparkles size={15} className="text-accent" />עוזר לנציג</span>
                  <button type="button" className="text-xs text-muted hover:text-ink inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    disabled={enriching} onClick={() => loadEnrich(open.id, true)} title="לחשב מחדש (קריאה למודל)">
                    <RefreshCw size={12} className={enriching ? 'animate-spin' : ''} />רענון
                  </button>
                </div>
                {enrich === undefined && <p className="text-muted text-xs">אוסף נתונים ומנסח…</p>}
                {enrich === null && !enriching && <p className="text-muted text-xs">אין עוזר כרגע (אין מפתח או שתקציב ה-AI היומי נגמר).</p>}
                {enrich && (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`pill ${enrich.urgency === 'high' ? 'text-off' : enrich.urgency === 'low' ? 'text-muted' : ''}`}>
                        דחיפות: {enrich.urgency === 'high' ? 'גבוהה' : enrich.urgency === 'low' ? 'נמוכה' : 'רגילה'}
                      </span>
                      <span className="text-xs text-muted">{enrich.model} · ${Number(enrich.cost_usd).toFixed(3)}</span>
                    </div>
                    <p className="whitespace-pre-wrap">{enrich.summary}</p>
                    {enrich.facts?.length > 0 && (
                      <ul className="list-disc ms-5 text-xs space-y-0.5">{enrich.facts.map((f, i) => <li key={i}>{f}</li>)}</ul>
                    )}
                    {enrich.suggested_reply && (
                      <div className="border border-line rounded-[8px] bg-surface px-2.5 py-1.5">
                        <div className="text-xs text-muted mb-1">טיוטת תשובה:</div>
                        <p className="whitespace-pre-wrap">{enrich.suggested_reply}</p>
                        <Button variant="ghost" className="text-xs py-1 mt-1" onClick={() => setReply(enrich.suggested_reply)}>השתמש בטיוטה (לעריכה לפני שליחה)</Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* השיחה: ההודעה המקורית + כל התשובות, כבועות צ'אט */}
            <div className="flex flex-col gap-2 max-h-[40vh] overflow-y-auto pe-1">
              <ChatBubble who="user" name={nameOf(open)} ts={open.created_at}>{open.body}</ChatBubble>
              {thread == null && <p className="text-xs text-muted text-center">טוען שיחה…</p>}
              {thread?.map((r) => (
                <ChatBubble key={r.id} who={r.sender} ts={r.created_at}
                  name={r.sender === 'admin' ? (r.admin_name || 'צוות') : nameOf(open)}
                  seen={r.sender === 'admin' ? r.seen_at : null}>
                  {r.body}
                </ChatBubble>
              ))}
              <div ref={threadEnd} />
            </div>

            {/* תיבת תשובה — Ctrl+Enter שולח */}
            <div className="border border-line rounded-[10px] bg-surface focus-within:border-accent">
              <textarea
                className="w-full bg-transparent px-3 py-2 min-h-[64px] resize-y focus:outline-none"
                placeholder={isPhone(open) ? 'הערה פנימית: מה סוכם בשיחה החוזרת…' : `תשובה ל${open.user_name}…`} value={reply} maxLength={4000}
                onChange={(e) => setReply(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendReply(); } }}
              />
              <div className="flex items-center justify-between gap-2 px-2 pb-2">
                <span className="text-xs text-muted">
                  {isPhone(open) ? 'המתקשר אינו רשום באתר — ההערה נשמרת לצוות בלבד, יש לחזור אליו בטלפון' : isWa(open) ? 'התשובה תישלח ללקוח בוואטסאפ (עד 24 שעות מההודעה האחרונה שלו)' : 'המשתמש יראה את התשובה במרכז העזרה ויקבל מייל'}
                </span>
                <Button className="text-sm py-1.5 shrink-0 whitespace-nowrap" onClick={sendReply} disabled={busy || !reply.trim()}>
                  <span className="flex items-center gap-1.5"><Send size={14} />{busy ? 'שומר…' : (isPhone(open) ? 'שמור הערה' : 'שלח תשובה')}</span>
                </Button>
              </div>
            </div>

            {transcript.length > 0 && (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted font-medium">מה המשתמש כבר ניסה ({transcript.length} שאלות לבוט)</summary>
                <div className="mt-2 space-y-2">
                  {transcript.map((t, i) => (
                    <div key={i} className="space-y-1">
                      <div className="bg-surface2/70 rounded-[8px] px-2.5 py-1.5 font-medium">{t.q}</div>
                      <div className="border border-line rounded-[8px] px-2.5 py-1.5 whitespace-pre-wrap">{t.a}</div>
                    </div>
                  ))}
                </div>
              </details>
            )}
            <div className="flex gap-2 flex-wrap">
              {open.status !== 'closed' && <Button onClick={() => setConfirmClose(open)} disabled={busy}>סמן כטופלה</Button>}
              {open.status === 'closed' && <Button variant="ghost" onClick={() => setStatus(open, 'read')} disabled={busy}>החזר לפתוחות</Button>}
              {open.status === 'read' && <Button variant="ghost" onClick={() => setStatus(open, 'new')} disabled={busy}>סמן כחדשה</Button>}
            </div>
          </div>
        )}
      </Modal>

      {/* אישור סימון כטופלה — הפיך, אבל מוריד את הפנייה מהתור */}
      <Modal open={!!confirmClose} onClose={() => setConfirmClose(null)} title="לסמן כטופלה?">
        {confirmClose && (
          <div className="space-y-4">
            <p className="text-sm">הפנייה של <b dir={isPhone(confirmClose) ? 'ltr' : undefined}>{nameOf(confirmClose)}</b> תסומן כטופלה ותרד מהתור. אפשר להחזיר אותה בכל רגע.</p>
            <div className="flex gap-2">
              <Button onClick={() => { setStatus(confirmClose, 'closed'); setConfirmClose(null); }} disabled={busy}>כן, טופלה</Button>
              <Button variant="ghost" onClick={() => setConfirmClose(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>
      </>}
    </div>
  );
}
