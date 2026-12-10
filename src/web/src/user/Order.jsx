import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Card, Button, Input, Select, SectionHead, ErrorNote, Modal, useAsync } from '../ui.jsx';
import { IL_CITIES } from '../cities.js';
import { Plus, Trash2, CreditCard, Headset, FileText } from 'lucide-react';

// הזמנות — the customer orders devices and chooses how to pay:
//  1. המכשירים: one row per device type — a select from the catalog + a quantity —
//     and "הוסף מכשיר" for another row;
//  2. פרטים לחשבונית ולמשלוח: invoice name, ID / company number, phone, email, address;
//  3. אופן התשלום: כרטיס אשראי (our pay page → Cardcom's secure page, where the
//     number of payments up to max_payments is picked) or מול נציג זימנא (the order
//     waits and the office calls to settle it).
// The server prices and validates; this page only names items, quantities and details.
// No device, quantity or payment method is pre-selected (memory: no default values);
// the details are offered back only from what the customer typed on their last order.
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : '');
const QTYS = Array.from({ length: 10 }, (_, i) => i + 1);
const EMPTY_BILLING = { name: '', tax_id: '', phone: '', email: '', city: '', street: '', house: '', apt: '', notes: '' };

// Mirrors services/orderBilling.js — the server decides; this only points at the field early.
function billingProblems(b) {
  const p = {};
  if (b.name.trim().length < 2) p.name = 'נא למלא שם מלא';
  if (b.tax_id.trim() && !/^\d{8,9}$/.test(b.tax_id.replace(/\D/g, ''))) p.tax_id = '9 ספרות';
  if (!/^0\d{8,9}$/.test(b.phone.replace(/[\s-]/g, ''))) p.phone = 'נא למלא מספר טלפון תקין';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(b.email.trim())) p.email = 'נא למלא כתובת אימייל תקינה';
  if (b.city.trim().length < 2) p.city = 'נא למלא עיר';
  if (b.street.trim().length < 2) p.street = 'נא למלא רחוב';
  if (!b.house.trim()) p.house = 'נא למלא מספר בית';
  return p;
}

function Field({ label, optional, problem, className = '', children }) {
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className="block text-sm font-medium mb-1">{label}{optional && <span className="text-muted font-normal"> (לא חובה)</span>}</span>
      {children}
      {problem && <span className="block text-off text-xs mt-1">{problem}</span>}
    </label>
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
        {o.proforma && (
          <a href={o.proforma.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent-dk hover:underline whitespace-nowrap">
            <FileText size={14} />חשבון עסקה{o.proforma.number ? ` ${o.proforma.number}` : ''}
          </a>
        )}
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
          {/* no card payment on this server and nobody promised a call: say how to pay */}
          {!card && o.pay_pref !== 'rep' && <span className="text-muted">תשלום בכרטיס אשראי אינו זמין כרגע — להסדרת התשלום צרו קשר עם זימנא: <span dir="ltr">04-3131481</span>.</span>}
        </div>
      )}
    </div>
  );
}

// A price quote the office sent — read and approved on the quote's own page.
function QuoteRow({ q, first }) {
  return (
    <div className={`px-5 py-3.5 text-sm ${first ? '' : 'border-t border-line'}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <b className="min-w-0 break-words">{q.description}</b>
        <span className="ms-auto text-muted text-[12.5px] whitespace-nowrap">הצעת מחיר {q.number} · {fmtD(q.created_at)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mt-1.5">
        <span>סה״כ <b dir="ltr">{ils(q.amount)}</b></span>
        {q.valid_until && <span className="text-muted">בתוקף עד {q.valid_until.split('-').reverse().join('.')}</span>}
        <a href={q.path} className="inline-flex items-center gap-1 text-accent-dk font-medium hover:underline whitespace-nowrap">
          <FileText size={14} />לצפייה ואישור
        </a>
      </div>
    </div>
  );
}

export default function Order() {
  const [data, setData] = useState(null);
  const nextId = useRef(1);
  const newRow = () => ({ id: nextId.current++, key: '', qty: '' });
  const [rows, setRows] = useState(() => [newRow()]); // one device type per row
  const [billing, setBilling] = useState(EMPTY_BILLING);
  const [remembered, setRemembered] = useState(false); // details came from the last order
  const [pay, setPay] = useState(''); // '' | 'card' | 'rep'
  const [tried, setTried] = useState(false); // "continue" pressed → show what is missing
  const [confirm, setConfirm] = useState(false);
  const [placed, setPlaced] = useState(null); // order id just placed for a representative
  const { busy, error, run } = useAsync();

  useEffect(() => {
    run(async () => {
      const d = await api.get('/orders');
      setData(d);
      if (d.last_billing) { setBilling({ ...EMPTY_BILLING, ...d.last_billing, notes: '' }); setRemembered(true); }
    }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const catalog = data?.catalog || [];
  const byKey = new Map(catalog.map((i) => [i.key, i]));
  const setRow = (id, patch) => { setPlaced(null); setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r))); };
  const lines = rows.filter((r) => byKey.has(r.key) && Number(r.qty) > 0)
    .map((r) => ({ ...byKey.get(r.key), qty: Number(r.qty), total: byKey.get(r.key).price * Number(r.qty) }));
  const total = lines.reduce((a, l) => a + l.total, 0);
  const rowsDone = rows.length > 0 && lines.length === rows.length; // every row has a device and a quantity
  const problems = billingProblems(billing);
  const bad = (k) => (tried ? problems[k] : undefined);
  const setB = (k) => (e) => setBilling((b) => ({ ...b, [k]: e.target.value }));

  const proceed = () => {
    setTried(true);
    if (rowsDone && pay && !Object.keys(problems).length) setConfirm(true);
  };
  const submit = () => run(async () => {
    const r = await api.post('/orders', { items: lines.map((l) => ({ key: l.key, qty: l.qty })), pay, billing });
    setConfirm(false);
    if (r.pay_path) { window.location.assign(r.pay_path); return; }
    setPlaced(r.id); setRows([newRow()]); setPay(''); setTried(false);
    setBilling((b) => ({ ...b, notes: '' })); setRemembered(false);
    setData(await api.get('/orders'));
    window.scrollTo({ top: 0, behavior: 'smooth' });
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
          {data.quotes?.length > 0 && (
            <div className="mb-5">
              <h3 className="font-bold mb-2">הצעות מחיר שממתינות לאישורכם</h3>
              <Card flush>
                {data.quotes.map((q, i) => <QuoteRow key={q.number} q={q} first={i === 0} />)}
              </Card>
            </div>
          )}
          <h3 className="font-bold mb-2">1. המכשירים</h3>
          <Card className="space-y-3">
            {rows.map((r, idx) => {
              const item = byKey.get(r.key);
              const taken = new Set(rows.filter((x) => x.id !== r.id).map((x) => x.key));
              return (
                <div key={r.id} className={`flex flex-wrap items-center gap-2 ${idx === 0 ? '' : 'pt-3 border-t border-line'}`}>
                  <Select className="flex-1 min-w-0 basis-full sm:basis-0 text-sm" value={r.key} aria-label="סוג המכשיר"
                    onChange={(e) => setRow(r.id, { key: e.target.value })}>
                    <option value="" disabled>בחרו מכשיר…</option>
                    {catalog.map((i) => <option key={i.key} value={i.key} disabled={taken.has(i.key)}>{i.label.replace(/^שעון שבת חכם — /, '')} — {ils(i.price)}</option>)}
                  </Select>
                  <Select className="w-24 text-sm" value={r.qty} aria-label="כמות" onChange={(e) => setRow(r.id, { qty: e.target.value })}>
                    <option value="" disabled>כמות</option>
                    {QTYS.map((n) => <option key={n} value={n}>{n}</option>)}
                  </Select>
                  <span className="ms-auto font-medium whitespace-nowrap" dir="ltr">{item && r.qty ? ils(item.price * Number(r.qty)) : ''}</span>
                  {rows.length > 1 && (
                    <button type="button" className="w-9 h-9 grid place-items-center rounded-[10px] text-muted hover:text-off cursor-pointer shrink-0"
                      aria-label="הסרת השורה" title="הסרת השורה" onClick={() => { setPlaced(null); setRows((rs) => rs.filter((x) => x.id !== r.id)); }}>
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              );
            })}
            {tried && !rowsDone && <p className="text-off text-xs">נא לבחור מכשיר וכמות בכל שורה.</p>}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-line">
              <Button variant="ghost" disabled={rows.length >= catalog.length} onClick={() => setRows((rs) => [...rs, newRow()])}>
                <span className="inline-flex items-center gap-1"><Plus size={15} />הוסף מכשיר</span>
              </Button>
              <span className="font-bold">סה״כ כולל מע״מ <span dir="ltr" className="ms-2">{ils(total)}</span></span>
            </div>
          </Card>

          <h3 className="font-bold mt-6 mb-2">2. פרטים לחשבונית ולמשלוח</h3>
          <Card>
            {remembered && <p className="text-xs text-muted mb-3">מילאנו את הפרטים מההזמנה הקודמת שלכם — אפשר לשנות.</p>}
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="שם מלא לחשבונית" problem={bad('name')}>
                <Input value={billing.name} onChange={setB('name')} maxLength={50} autoComplete="name" />
              </Field>
              <Field label="ת.ז. / ח.פ." optional problem={bad('tax_id')}>
                <Input value={billing.tax_id} onChange={setB('tax_id')} maxLength={10} inputMode="numeric" dir="ltr" />
              </Field>
              <Field label="טלפון" problem={bad('phone')}>
                <Input value={billing.phone} onChange={setB('phone')} maxLength={12} type="tel" inputMode="tel" dir="ltr" autoComplete="tel" />
              </Field>
              <Field label="אימייל (לשם תישלח החשבונית)" problem={bad('email')}>
                <Input value={billing.email} onChange={setB('email')} maxLength={100} type="email" dir="ltr" autoComplete="email" />
              </Field>
              <Field label="עיר" problem={bad('city')}>
                <Input value={billing.city} onChange={setB('city')} maxLength={50} list={billing.city ? 'order-cities' : undefined} autoComplete="address-level2" />
                <datalist id="order-cities">{IL_CITIES.map((c) => <option key={c} value={c} />)}</datalist>
              </Field>
              <Field label="רחוב" problem={bad('street')}>
                <Input value={billing.street} onChange={setB('street')} maxLength={40} autoComplete="address-line1" />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="מספר בית" problem={bad('house')}>
                  <Input value={billing.house} onChange={setB('house')} maxLength={10} />
                </Field>
                <Field label="דירה" optional>
                  <Input value={billing.apt} onChange={setB('apt')} maxLength={10} />
                </Field>
              </div>
              <Field label="הערות להזמנה" optional className="md:col-span-2">
                <textarea className="border border-line rounded-[10px] px-3 py-2.5 bg-surface w-full focus:outline-none focus:border-accent" rows={2}
                  maxLength={500} value={billing.notes} onChange={setB('notes')} placeholder="קומה, שעות נוחות, כתובת אחרת להתקנה…" />
              </Field>
            </div>
          </Card>

          <h3 className="font-bold mt-6 mb-2">3. איך תרצו לשלם?</h3>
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
          {tried && !pay && <p className="text-off text-xs mt-1.5">נא לבחור אופן תשלום.</p>}
          <Button className="w-full md:w-auto mt-4" disabled={busy || !lines.length} onClick={proceed}>המשך להזמנה</Button>
          {!lines.length && <p className="text-xs text-muted mt-1.5">בחרו מכשיר וכמות כדי להמשיך.</p>}
          {tried && lines.length > 0 && Object.keys(problems).length > 0 && <p className="text-off text-xs mt-1.5">חסרים פרטים בטופס — ראו את השדות המסומנים למעלה.</p>}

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
        <div className="text-sm mt-3 space-y-0.5 break-words">
          <div><span className="text-muted">לחשבונית: </span>{billing.name}{billing.tax_id ? ` · ${billing.tax_id}` : ''}</div>
          <div><span className="text-muted">קשר: </span><span dir="ltr">{billing.phone}</span> · <span dir="ltr">{billing.email}</span></div>
          <div><span className="text-muted">כתובת: </span>{billing.street} {billing.house}{billing.apt ? `, דירה ${billing.apt}` : ''}, {billing.city}</div>
        </div>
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
