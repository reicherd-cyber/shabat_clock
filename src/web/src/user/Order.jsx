import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Card, Button, SectionHead, ErrorNote, Modal, useAsync } from '../ui.jsx';
import { Minus, Plus, CreditCard, Headset, FileText } from 'lucide-react';

// הזמנות — the customer orders from the catalog and chooses how to pay:
//  · כרטיס אשראי → our pay page → Cardcom's secure page, where the number of
//    payments (up to max_payments) is picked;
//  · מול נציג זימנא → the order waits and the office calls to settle it.
// The server prices the order; this page only names items and quantities.
// Nothing is pre-selected: no item, no payment method (memory: no default values).
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : '');
const MAX_QTY = 20;

function Stepper({ value, onChange, label }) {
  const btn = 'w-9 h-9 grid place-items-center rounded-[10px] border border-line bg-surface cursor-pointer hover:border-accent disabled:opacity-40 disabled:cursor-default';
  return (
    <span className="inline-flex items-center gap-1.5 shrink-0" dir="ltr">
      <button type="button" className={btn} disabled={value <= 0} onClick={() => onChange(value - 1)} aria-label={`פחות — ${label}`}><Minus size={15} /></button>
      <span className="w-6 text-center font-bold tabular-nums" aria-live="polite">{value}</span>
      <button type="button" className={btn} disabled={value >= MAX_QTY} onClick={() => onChange(value + 1)} aria-label={`עוד — ${label}`}><Plus size={15} /></button>
    </span>
  );
}

function PayChoice({ checked, onPick, Icon, title, children, disabled }) {
  return (
    <label className={`flex items-start gap-3 rounded-[12px] border px-4 py-3 ${disabled ? 'opacity-50' : 'cursor-pointer'} ${checked ? 'border-accent bg-[#E4EFFE]' : 'border-line bg-surface'}`}>
      <input type="radio" name="pay" className="mt-1 shrink-0" checked={checked} disabled={disabled} onChange={onPick} />
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 font-bold text-sm"><Icon size={16} className="shrink-0" />{title}</span>
        <span className="block text-sm text-muted mt-0.5">{children}</span>
      </span>
    </label>
  );
}

function OrderRow({ o, first, card, onPay, busy }) {
  const cancelled = o.status === 'cancelled';
  const paidUp = !cancelled && o.due <= 0;
  const state = cancelled ? ['בוטלה', 'bg-surface2 text-muted']
    : paidUp ? ['שולם', 'bg-[#E7F6EC] text-[#006e00]']
      : o.paid > 0 ? ['שולם חלקית', 'bg-[#FEF4D6] text-[#92400E]']
        : ['ממתין לתשלום', 'bg-[#FEF4D6] text-[#92400E]'];
  return (
    <div className={`px-5 py-3.5 text-sm ${first ? '' : 'border-t border-line'}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b className="min-w-0 break-words">{o.description}</b>
        <span className={`text-xs font-medium rounded-full px-2 py-0.5 whitespace-nowrap ${state[1]}`}>{state[0]}</span>
        <span className="ms-auto text-muted text-[12.5px] whitespace-nowrap">הזמנה {o.id} · {fmtD(o.created_at)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5">
        <span>סה״כ <b dir="ltr">{ils(o.amount)}</b></span>
        {o.paid > 0 && <span>שולם <b dir="ltr" style={{ color: '#006e00' }}>{ils(o.paid)}</b></span>}
        {!cancelled && o.due > 0 && <span>לתשלום <b dir="ltr" style={{ color: '#e11d48' }}>{ils(o.due)}</b></span>}
        {o.invoices.map((d, i) => (
          <a key={i} href={d.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent-dk hover:underline whitespace-nowrap">
            <FileText size={14} />חשבונית{d.number ? ` ${d.number}` : ''}
          </a>
        ))}
      </div>
      {!cancelled && o.due > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mt-2.5">
          {card && <Button disabled={busy} onClick={() => onPay(o)}>לתשלום בכרטיס אשראי</Button>}
          {o.pay_pref === 'rep' && <span className="text-muted">נציג זימנא יצור איתכם קשר להסדרת התשלום.</span>}
        </div>
      )}
    </div>
  );
}

export default function Order() {
  const [data, setData] = useState(null);
  const [qty, setQty] = useState({}); // catalog key → quantity
  const [pay, setPay] = useState(''); // '' | 'card' | 'rep'
  const [confirm, setConfirm] = useState(false);
  const [placed, setPlaced] = useState(null); // order id just placed for a representative
  const { busy, error, run } = useAsync();

  const load = () => run(async () => setData(await api.get("/orders"))).catch(() => {});
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const catalog = data?.catalog || [];
  const lines = catalog.filter((i) => qty[i.key] > 0).map((i) => ({ ...i, qty: qty[i.key], total: i.price * qty[i.key] }));
  const total = lines.reduce((a, l) => a + l.total, 0);
  const ready = lines.length > 0 && pay !== '';

  const submit = () => run(async () => {
    const r = await api.post('/orders', { items: lines.map((l) => ({ key: l.key, qty: l.qty })), pay });
    setConfirm(false);
    if (r.pay_path) { window.location.assign(r.pay_path); return; }
    setPlaced(r.id); setQty({}); setPay('');
    setData(await api.get('/orders'));
  }).catch(() => {});
  const payExisting = (o) => run(async () => {
    const r = await api.post(`/orders/${o.id}/pay`, {});
    window.location.assign(r.pay_path);
  }).catch(() => {});

  return (
    <>
      <SectionHead title="הזמנת מכשיר" />
      {!confirm && <ErrorNote error={error} />}
      {placed && (
        <div className="bg-on-bg text-on rounded-[10px] px-4 py-3 text-sm mb-3">
          <b>ההזמנה התקבלה (מס׳ {placed}).</b> נציג זימנא יצור איתכם קשר להסדרת התשלום.
        </div>
      )}
      {!data && !error && <Card>טוען…</Card>}

      {data && (
        <>
          <Card flush>
            {catalog.map((i, idx) => (
              <div key={i.key} className={`flex items-center gap-3 px-5 py-3 text-sm ${idx === 0 ? '' : 'border-t border-line'}`}>
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{i.label}</span>
                  <span className="block text-muted" dir="ltr" style={{ textAlign: 'right' }}>{ils(i.price)}</span>
                </span>
                <Stepper value={qty[i.key] || 0} label={i.label} onChange={(n) => { setPlaced(null); setQty((q) => ({ ...q, [i.key]: n })); }} />
              </div>
            ))}
            <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-line bg-surface2 font-bold">
              <span>סה״כ כולל מע״מ</span>
              <span dir="ltr">{ils(total)}</span>
            </div>
          </Card>

          <h3 className="font-bold mt-6 mb-2">איך תרצו לשלם?</h3>
          <div className="grid gap-2.5 md:grid-cols-2">
            <PayChoice checked={pay === 'card'} onPick={() => setPay('card')} Icon={CreditCard} title="כרטיס אשראי" disabled={!data.card}>
              {data.card
                ? `תשלום עכשיו בדף מאובטח${data.max_payments > 1 ? `, עד ${data.max_payments} תשלומים` : ''}. חשבונית נשלחת מיד לאחר התשלום.`
                : 'תשלום בכרטיס אינו זמין כרגע.'}
            </PayChoice>
            <PayChoice checked={pay === 'rep'} onPick={() => setPay('rep')} Icon={Headset} title="תשלום מול נציג זימנא">
              ההזמנה נרשמת עכשיו, ונציג יצור איתכם קשר להסדרת התשלום.
            </PayChoice>
          </div>
          <Button className="w-full md:w-auto mt-4" disabled={!ready || busy} onClick={() => setConfirm(true)}>המשך להזמנה</Button>
          {!ready && <p className="text-xs text-muted mt-1.5">בחרו לפחות פריט אחד ואופן תשלום.</p>}

          {data.orders.length > 0 && (
            <>
              <SectionHead title="ההזמנות שלי" />
              <Card flush>
                {data.orders.map((o, i) => <OrderRow key={o.id} o={o} first={i === 0} card={data.card} onPay={payExisting} busy={busy} />)}
              </Card>
            </>
          )}
        </>
      )}

      <Modal open={confirm} onClose={() => !busy && setConfirm(false)} title="אישור הזמנה">
        <ul className="divide-y divide-line border-y border-line text-sm">
          {lines.map((l) => (
            <li key={l.key} className="flex justify-between gap-3 py-2">
              <span className="min-w-0">{l.qty > 1 ? `${l.qty}× ` : ''}{l.label}</span>
              <span className="shrink-0 font-medium" dir="ltr">{ils(l.total)}</span>
            </li>
          ))}
        </ul>
        <p className="flex justify-between font-bold mt-3"><span>סה״כ כולל מע״מ</span><span dir="ltr">{ils(total)}</span></p>
        <p className="text-sm mt-3">
          {pay === 'card'
            ? 'ההזמנה תירשם ותועברו לדף התשלום המאובטח. מספר התשלומים נבחר שם.'
            : 'ההזמנה תירשם, ונציג זימנא יצור איתכם קשר להסדרת התשלום.'}
        </p>
        <ErrorNote error={error} />
        <div className="flex gap-2 justify-end mt-4">
          <Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>ביטול</Button>
          <Button disabled={busy} onClick={submit}>{busy ? 'שולח…' : pay === 'card' ? 'אישור ומעבר לתשלום' : 'אישור הזמנה'}</Button>
        </div>
      </Modal>
    </>
  );
}
