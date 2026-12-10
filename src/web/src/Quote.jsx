import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { publicApi, tokens } from './api.js';
import { Wordmark } from './ui.jsx';
import { Printer } from 'lucide-react';

// The customer's price-quote page (הצעת מחיר) — reached from the link the office
// sends (no login; the link's token is the key). A printable document: who it is
// for, what is offered, the price including VAT and until when it holds. "Approve"
// (after a second, explicit press) turns the quote into an order; nothing is charged
// here — a paid order goes through the order's own pay page.
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: 'numeric' }) : '');
const fmtYmd = (s) => (s ? s.split('-').reverse().join('.') : '');

export default function Quote() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [justApproved, setJustApproved] = useState(false);

  useEffect(() => {
    let stop = false;
    publicApi.get(`/quote/${token}`).then((d) => { if (!stop) setData(d); }).catch((e) => { if (!stop) setError(e); });
    return () => { stop = true; };
  }, [token]);

  const approve = async () => {
    setBusy(true); setError(null);
    try {
      setData(await publicApi.post(`/quote/${token}/approve`, {}));
      setJustApproved(true); setConfirm(false);
    } catch (e) {
      setError(e);
      // The quote may have changed under the customer (approved elsewhere, cancelled, expired).
      publicApi.get(`/quote/${token}`).then(setData).catch(() => {});
    }
    setBusy(false);
  };

  const open = data?.state === 'open';

  return (
    <div className="quote-page min-h-screen flex flex-col items-center px-4 py-8 print:p-0 print:min-h-0">
      <div className="w-full max-w-xl bg-surface rounded-[18px] shadow-[0_10px_40px_rgba(0,0,0,.18)] overflow-hidden print:shadow-none print:rounded-none print:max-w-none">
        {!data && !error && <p className="p-8 text-center text-muted">טוען…</p>}
        {error && !data && (
          <p className="p-8 text-center text-off">
            {error.status === 404 ? 'הקישור אינו תקין או שהצעת המחיר הוסרה.' : 'לא הצלחנו לטעון את הדף כרגע. נסו לרענן בעוד רגע.'}
          </p>
        )}

        {data && (
          <>
            <div className="px-6 pt-6 pb-4 flex items-start justify-between gap-4 border-b border-line">
              <div className="min-w-0">
                <h1 className="font-bold text-xl">הצעת מחיר</h1>
                <p className="text-sm text-muted mt-0.5">מספר {data.number} · {fmtD(data.created_at)}</p>
              </div>
              <div className="shrink-0"><Wordmark size={44} /></div>
            </div>

            <div className="px-6 py-4 space-y-4">
              {data.name && <p className="text-sm"><span className="text-muted">לכבוד: </span><b>{data.name}</b></p>}

              {data.items ? (
                <ul className="divide-y divide-line border-y border-line">
                  {data.items.map((it, i) => (
                    <li key={i} className="flex justify-between gap-3 py-2.5 text-sm">
                      <span className="min-w-0">
                        <span className="block break-words">{it.label}</span>
                        <span className="block text-muted text-[12.5px]">{it.qty} × <span dir="ltr">{ils(it.unit)}</span></span>
                      </span>
                      <span className="shrink-0 font-medium" dir="ltr">{ils(it.total)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm border-y border-line py-2.5 break-words">{data.description}</p>}

              <dl className="text-sm space-y-1">
                {data.discount > 0 && (
                  <>
                    <div className="flex justify-between"><dt className="text-muted">מחיר מחירון</dt><dd dir="ltr">{ils(data.amount + data.discount)}</dd></div>
                    <div className="flex justify-between"><dt className="text-muted">הנחה</dt><dd dir="ltr" style={{ color: '#006e00' }}>-{ils(data.discount)}</dd></div>
                  </>
                )}
                <div className="flex justify-between text-base font-bold pt-1"><dt>סה״כ כולל מע״מ</dt><dd dir="ltr">{ils(data.amount)}</dd></div>
              </dl>

              {data.notes && <p className="text-sm break-words"><span className="text-muted">הערות: </span>{data.notes}</p>}
              {data.valid_until && <p className="text-sm"><span className="text-muted">ההצעה בתוקף עד: </span><b>{fmtYmd(data.valid_until)}</b></p>}
              <p className="text-[12px] text-muted leading-relaxed">הצעת מחיר אינה חשבונית. חשבונית מס-קבלה נשלחת לאחר התשלום.</p>
            </div>

            <div className="px-6 pb-6 space-y-3">
              {data.state === 'approved' && (
                <div className="rounded-xl bg-on-bg text-on px-4 py-3 text-sm text-center">
                  <b>{justApproved ? 'ההצעה אושרה, תודה!' : 'ההצעה אושרה.'}</b>
                  <div className="mt-0.5">נפתחה הזמנה מספר {data.order_id}.{!data.pay_path && ' נציג זימנא יצור איתכם קשר להמשך.'}</div>
                </div>
              )}
              {data.state === 'approved' && data.pay_path && (
                <a href={data.pay_path} className="print:hidden flex items-center justify-center w-full h-12 rounded-full bg-accent text-white font-semibold text-[15px] hover:bg-accent-dk transition-colors">
                  לתשלום מאובטח בכרטיס אשראי
                </a>
              )}
              {data.state === 'expired' && <p className="rounded-xl bg-[#FEF4D6] text-[#92400E] px-4 py-3 text-sm text-center">תוקף ההצעה פג. לקבלת הצעה מעודכנת: 04-3131481.</p>}
              {data.state === 'cancelled' && <p className="rounded-xl bg-surface2 text-muted px-4 py-3 text-sm text-center">הצעת המחיר בוטלה.</p>}
              {error && <p className="text-off text-sm text-center print:hidden">{String(error.message || error)}</p>}

              {open && !confirm && (
                <button onClick={() => { setError(null); setConfirm(true); }}
                  className="print:hidden w-full h-12 rounded-full bg-accent text-white font-semibold text-[15px] cursor-pointer hover:bg-accent-dk transition-colors">
                  אישור ההצעה והזמנה
                </button>
              )}
              {open && confirm && (
                <div className="print:hidden rounded-xl border border-line px-4 py-3 space-y-3">
                  <p className="text-sm">לאשר את ההצעה? תיפתח הזמנה על סך <b dir="ltr">{ils(data.amount)}</b> כולל מע״מ. בשלב הזה לא מתבצע חיוב.</p>
                  <div className="flex gap-2">
                    <button onClick={approve} disabled={busy}
                      className="flex-1 h-11 rounded-full bg-accent text-white font-semibold text-sm cursor-pointer hover:bg-accent-dk disabled:opacity-60 transition-colors">
                      {busy ? 'מאשר…' : 'כן, מאשר/ת'}
                    </button>
                    <button onClick={() => setConfirm(false)} disabled={busy}
                      className="flex-1 h-11 rounded-full border border-line text-sm cursor-pointer hover:bg-surface2">ביטול</button>
                  </div>
                </div>
              )}
              <button onClick={() => window.print()}
                className="print:hidden w-full inline-flex items-center justify-center gap-1.5 h-10 rounded-full border border-line text-sm cursor-pointer hover:bg-surface2">
                <Printer size={15} />הדפסה / שמירה כ-PDF
              </button>
            </div>
          </>
        )}
      </div>
      {tokens.user && <a href="/order" className="print:hidden mt-5 text-white/90 text-sm underline">חזרה להזמנות שלי</a>}
      <p className="mt-6 text-white/60 text-xs print:text-muted print:mt-3">זימנא · 04-3131481</p>
    </div>
  );
}
