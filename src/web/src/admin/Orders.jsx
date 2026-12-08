import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ShoppingCart, FileText, Plus, Phone, UserRound } from 'lucide-react';
import { adminApi } from '../api.js';
import { Card, Button, Input, Modal, ErrorNote, useAsync, SectionHead, FilterSelect, RangeFilter, rangeStamps, RANGE_LOG, Stat, useSort, SortTh } from '../ui.jsx';
import { useLeadOrders } from './LeadOrders.jsx';

// Admin הזמנות: every order in one list — who, what, how much, what was paid, what
// is still owed, and the invoices issued — filtered by period, order status, payment
// state and free text. A row opens the customer's sales card on that order.
const ORDER_STATUS = { open: 'פתוחה', delivered: 'סופקה', cancelled: 'בוטלה' };
const PAY_STATE = { unpaid: 'לא שולם', partial: 'שולם חלקית', paid: 'שולם במלואו' };
const PAY_CLS = { unpaid: 'bg-off-bg text-off', partial: 'bg-[#FEF4D6] text-[#92400E]', paid: 'bg-[#E7F6EC] text-[#006e00]' };
// How a customer who ordered from their own panel asked to pay (null = the office wrote the order).
const PAY_PREF = { rep: 'הזמנת לקוח · תשלום מול נציג', card: 'הזמנת לקוח · כרטיס אשראי', office: 'נרשמה במשרד' };
const EMPTY = { status: '', pay: '', pref: '', q: '', range: 'all', fromDate: '', fromHour: '', toDate: '', toHour: '' };
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : '');

export function Orders() {
  const [f, setF] = useState(EMPTY);
  const [data, setData] = useState(null);
  const { busy, error, run } = useAsync();
  const nav = useNavigate();
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v }));
  const stamps = useMemo(() => rangeStamps(f.range, f), [f.range, f.fromDate, f.fromHour, f.toDate, f.toHour]);

  const load = async () => {
    const q = new URLSearchParams();
    for (const k of ['status', 'pay', 'pref', 'q']) if (f[k]) q.set(k, f[k]);
    if (stamps.from) q.set('from', stamps.from);
    if (stamps.to) q.set('to', stamps.to);
    setData(await adminApi.get(`/crm/orders?${q}`));
  };
  useEffect(() => {
    const t = setTimeout(() => { run(load).catch(() => {}); }, f.q ? 400 : 0);
    return () => clearTimeout(t);
  }, [f]); // eslint-disable-line react-hooks/exhaustive-deps

  // One order, opened right here: the same card as on the sales card and the customer
  // card, with every action (edit, payment, invoice, proforma, pay link) — LeadOrders.jsx.
  const [view, setView] = useState(null); // { orderId, lead } — lead = the order's sales card with its orders
  const openOrder = (o) => run(async () => {
    setView({ orderId: o.id, lead: await adminApi.get(`/crm/leads/${o.lead_id}`) });
  }).catch(() => {});
  const orders = useLeadOrders({
    lead: view?.lead || null,
    only: view?.orderId || null,
    onChanged: async () => {
      if (view) setView({ ...view, lead: await adminApi.get(`/crm/leads/${view.lead.id}`) });
      await load(); // the row, the totals and the tiles behind the dialog
    },
  });

  const filtering = Object.keys(EMPTY).some((k) => f[k] !== EMPTY[k]);
  // Column-header sort — of the rows on screen (the server returns the newest 500).
  const sort = useSort();
  const rows = useMemo(() => sort.apply(data?.rows || [], {
    id: (o) => o.id, date: (o) => (o.created_at ? new Date(o.created_at).getTime() : null), customer: (o) => o.lead_name, what: (o) => o.description,
    amount: (o) => Number(o.amount), paid: (o) => Number(o.paid), due: (o) => Number(o.due),
    pay: (o) => PAY_STATE[o.pay_state], status: (o) => ORDER_STATUS[o.status] || o.status,
    docs: (o) => (o.invoices?.[0]?.number ?? o.proforma?.number ?? null),
  }), [data, sort.sort]); // eslint-disable-line react-hooks/exhaustive-deps
  const t = data?.totals;

  return (
    <div className="space-y-4">
      <SectionHead title="הזמנות" />
      <p className="text-sm text-muted -mt-2">כל ההזמנות במקום אחד. לחיצה על שורה (או ״פתח״) פותחת את ההזמנה כאן, עם כל הפעולות: עריכה, רישום תשלום, קישור לתשלום, חשבונית וחשבון עסקה.</p>

      <Card className="flex gap-2 items-center flex-wrap">
        <FilterSelect className="py-2 text-sm w-36" value={f.status} onChange={(e) => set('status')(e.target.value)}>
          <option value="">כל הסטטוסים</option>
          {Object.entries(ORDER_STATUS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-40" value={f.pay} onChange={(e) => set('pay')(e.target.value)}>
          <option value="">כל מצבי התשלום</option>
          {Object.entries(PAY_STATE).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-52" value={f.pref} onChange={(e) => set('pref')(e.target.value)}>
          <option value="">כל ההזמנות (לקוח / משרד)</option>
          {Object.entries(PAY_PREF).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
        </FilterSelect>
        <RangeFilter value={f.range} onChange={set('range')} keys={RANGE_LOG} hours custom={f} onCustom={(p) => setF((x) => ({ ...x, ...p }))} />
        <Input className="w-56 py-2 text-sm" placeholder="חיפוש: לקוח, טלפון או פריט…" value={f.q} onChange={(e) => set('q')(e.target.value)} />
        {filtering && <Button variant="ghost" onClick={() => setF(EMPTY)}>נקה סינון</Button>}
      </Card>

      <ErrorNote error={error} />

      {t && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Stat label="הזמנות" value={t.count} />
          <Stat label="סה״כ הוזמן" value={ils(t.amount)} />
          <Stat label="שולם" value={<span style={{ color: '#006e00' }}>{ils(t.paid)}</span>} />
          <Stat label="יתרה לגבייה" value={<span style={{ color: t.due > 0 ? '#e11d48' : undefined }}>{ils(t.due)}</span>} ok={t.due > 0 ? false : undefined} />
        </div>
      )}

      {/* An order always belongs to a customer: the button goes to the sales page's
          "order for an existing customer" picker, which opens the order form on their card. */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        {data ? <p className="text-muted text-sm">{data.rows.length} הזמנות{data.rows.length >= 500 ? '+' : ''}{filtering ? ' (מסונן)' : ''}{sort.sort && data.rows.length >= 500 ? ' · המיון חל על 500 ההזמנות האחרונות בלבד' : ''}</p> : <span />}
        <Button onClick={() => nav('/admin/crm?order=new')}>
          <span className="inline-flex items-center gap-1"><Plus size={16} />הזמנה חדשה</span>
        </Button>
      </div>

      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted">
            <tr className="border-b border-line">
              <SortTh k="id" sort={sort} className="px-3! py-2! text-start font-medium">מס׳</SortTh>
              <SortTh k="date" sort={sort} className="px-3! py-2! text-start font-medium">תאריך</SortTh>
              <SortTh k="customer" sort={sort} className="px-3! py-2! text-start font-medium">לקוח</SortTh>
              <SortTh k="what" sort={sort} className="px-3! py-2! text-start font-medium">מה הוזמן</SortTh>
              <SortTh k="amount" sort={sort} className="px-3! py-2! text-start font-medium">סכום</SortTh>
              <SortTh k="paid" sort={sort} className="px-3! py-2! text-start font-medium">שולם</SortTh>
              <SortTh k="due" sort={sort} className="px-3! py-2! text-start font-medium">יתרה</SortTh>
              <SortTh k="pay" sort={sort} className="px-3! py-2! text-start font-medium">תשלום</SortTh>
              <SortTh k="status" sort={sort} className="px-3! py-2! text-start font-medium">סטטוס</SortTh>
              <SortTh k="docs" sort={sort} className="px-3! py-2! text-start font-medium">חשבוניות</SortTh>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.id} onClick={() => openOrder(o)}
                className={`border-b border-line cursor-pointer hover:bg-surface2/50 ${o.status === 'cancelled' ? 'opacity-50' : ''}`}>
                <td className="px-3 py-2 text-muted">{o.id}</td>
                <td className="px-3 py-2 whitespace-nowrap text-muted">{fmtD(o.created_at)}</td>
                <td className="px-3 py-2">
                  <div className="font-medium">{o.lead_name}</div>
                  {o.lead_phone && <div className="text-xs text-muted" dir="ltr">{String(o.lead_phone).split(',')[0]}</div>}
                </td>
                <td className="px-3 py-2 min-w-0">
                  <span className="block truncate max-w-[20rem]">{o.description}</span>
                  {o.pay_pref && (
                    <span className={`inline-block mt-0.5 text-[11px] font-medium rounded-full px-2 py-px whitespace-nowrap ${o.pay_pref === 'rep' && o.due > 0 && o.status === 'open' ? 'bg-[#FEF4D6] text-[#92400E]' : 'bg-surface2 text-muted'}`}>{PAY_PREF[o.pay_pref]}</span>
                  )}
                </td>
                <td className="px-3 py-2 whitespace-nowrap" dir="ltr">{ils(o.amount)}</td>
                <td className="px-3 py-2 whitespace-nowrap" dir="ltr" style={{ color: Number(o.paid) > 0 ? '#006e00' : undefined }}>{ils(o.paid)}</td>
                <td className="px-3 py-2 whitespace-nowrap font-medium" dir="ltr" style={{ color: o.due > 0 && o.status !== 'cancelled' ? '#e11d48' : undefined }}>{ils(o.due)}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className={`text-xs font-medium rounded-full px-2 py-0.5 ${PAY_CLS[o.pay_state]}`}>{PAY_STATE[o.pay_state]}</span>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{ORDER_STATUS[o.status] || o.status}</td>
                <td className="px-3 py-2">
                  <div className="flex gap-1 flex-wrap">
                    {o.proforma?.url && (
                      <a href={o.proforma.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="פתיחת חשבון העסקה (PDF)"
                        className="inline-flex items-center gap-1 text-xs font-medium rounded-full border border-line text-muted px-2 py-0.5 hover:bg-surface2">
                        <FileText size={11} />עסקה {o.proforma.number}
                      </a>
                    )}
                    {o.invoices.map((d) => (
                      <a key={d.number} href={d.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="פתיחת החשבונית (PDF)"
                        className="inline-flex items-center gap-1 text-xs font-medium rounded-full border border-accent text-accent px-2 py-0.5 hover:bg-surface2">
                        <FileText size={11} />{d.number}
                      </a>
                    ))}
                  </div>
                </td>
                <td className="px-3 py-2">
                  <Button variant="ghost" className="!px-2.5 !py-1 text-xs whitespace-nowrap" disabled={busy}
                    onClick={(e) => { e.stopPropagation(); openOrder(o); }}>פתח</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data && data.rows.length === 0 && (
          <div className="p-8 text-center text-muted flex flex-col items-center gap-2">
            <ShoppingCart size={22} />
            {filtering ? 'אין הזמנות בסינון הנוכחי' : 'אין הזמנות עדיין — פותחים הזמנה מ״מכירות ולידים״'}
          </div>
        )}
      </Card>
      {busy && !data && <p className="text-muted text-sm">טוען…</p>}

      {/* הזמנה אחת, פתוחה כאן — עם כל הפעולות */}
      <Modal open={!!view} onClose={() => setView(null)} title={view ? `הזמנה ${view.orderId} — ${view.lead.name}` : ''}>
        {view && (
          <div className="space-y-3">
            {orders.section}
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              <Link to={`/admin/crm?open=${view.lead.id}`} className="text-accent-dk hover:underline inline-flex items-center gap-1">
                <UserRound size={13} />כרטיס המכירות של הלקוח →
              </Link>
              <Link to={`/admin/contact?lead=${view.lead.id}`} className="text-accent-dk hover:underline inline-flex items-center gap-1">
                <Phone size={13} />כרטיס לקוח מלא →
              </Link>
            </div>
          </div>
        )}
      </Modal>
      {orders.modals}
    </div>
  );
}
