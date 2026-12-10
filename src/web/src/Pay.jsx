import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { publicApi, tokens } from './api.js';
import { Wordmark } from './ui.jsx';

// The customer's pay page — reached from the link we send (no login; the link's
// token is the key). Shows the order and what is due; "pay" opens Cardcom's secure
// card page. Card details are typed on Cardcom, never here. On return (?r=ok|fail)
// it asks the server to verify with Cardcom before saying anything was paid.
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;

export default function Pay() {
  const { token } = useParams();
  const [sp] = useSearchParams();
  const back = sp.get('r'); // ok | fail | cancel | null
  const tx = sp.get('t');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(Boolean(back === 'ok' && tx));

  useEffect(() => {
    let stop = false;
    let tries = 0;
    const load = async () => {
      try {
        const d = await publicApi.get(back && tx ? `/pay/${token}/status?t=${encodeURIComponent(tx)}` : `/pay/${token}`);
        if (stop) return;
        setData(d);
        // Cardcom can take a moment to finalize — re-check a few times after a success return.
        if (back === 'ok' && d.payment?.status === 'pending' && tries < 6) { tries += 1; setTimeout(load, 2500); return; }
        setChecking(false);
      } catch (e) {
        if (stop) return;
        // A hiccup right after paying must not read as "invalid link": try again a
        // few times (a link that really is invalid answers 404 — no point retrying).
        if (e.status !== 404 && tries < 6) { tries += 1; setTimeout(load, 2500); return; }
        setError(e); setChecking(false);
      }
    };
    load();
    return () => { stop = true; };
  }, [token, back, tx]);

  const pay = async () => {
    setBusy(true); setError(null);
    try {
      const r = await publicApi.post(`/pay/${token}/start`, { after: back || undefined }, tokens.admin || null);
      window.location.assign(r.url);
    } catch (e) { setError(e); setBusy(false); }
  };

  const paidNow = data?.payment?.status === 'paid';
  // Came back as "ok" but the server (which asks Cardcom) says this attempt failed.
  const failedNow = back === 'ok' && data?.payment?.status === 'failed';
  const settled = data && data.due <= 0;

  return (
    <div className="min-h-screen flex flex-col items-center px-5 py-10"
      style={{ background: 'linear-gradient(176deg,#2E4D56 0%,#2E4D56 30%,#3C5A63 58%,#6E858D 85%,#A6B0B4 100%)' }}>
      <div className="brand-dark mb-8"><Wordmark size={56} /></div>

      <div className="w-full max-w-md bg-surface rounded-[18px] shadow-[0_10px_40px_rgba(0,0,0,.18)] overflow-hidden">
        {!data && !error && <p className="p-8 text-center text-muted">טוען…</p>}
        {error && !data && (
          <p className="p-8 text-center text-off">
            {error.status === 404 ? 'הקישור אינו תקין או שפג תוקפו.' : 'לא הצלחנו לטעון את הדף כרגע. אם שילמתם — התשלום נשמר; נסו לרענן בעוד רגע.'}
          </p>
        )}

        {data && (
          <>
            {data.test && <div className="bg-[#FEF4D6] text-[#92400E] text-xs text-center py-1.5">סביבת בדיקות — לא מתבצע חיוב אמיתי</div>}
            <div className="px-6 pt-6 pb-4">
              <p className="text-sm text-muted">הזמנה {data.order_id}{data.name ? ` · ${data.name}` : ''}</p>
              <h1 className="font-bold text-lg mt-0.5">{settled ? 'ההזמנה שולמה' : 'תשלום הזמנה'}</h1>
            </div>

            <div className="px-6 pb-2">
              {data.items ? (
                <ul className="divide-y divide-line border-y border-line">
                  {data.items.map((it, i) => (
                    <li key={i} className="flex justify-between gap-3 py-2.5 text-sm">
                      <span>{it.qty > 1 ? `${it.qty}× ` : ''}{it.label}</span>
                      <span className="shrink-0 font-medium" dir="ltr">{ils(it.total)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm border-y border-line py-2.5">{data.description}</p>}
              <dl className="text-sm mt-3 space-y-1">
                <div className="flex justify-between"><dt className="text-muted">סה״כ כולל מע״מ</dt><dd dir="ltr">{ils(data.amount)}</dd></div>
                {data.paid > 0 && <div className="flex justify-between"><dt className="text-muted">שולם</dt><dd dir="ltr" style={{ color: '#006e00' }}>{ils(data.paid)}</dd></div>}
                {!settled && <div className="flex justify-between text-base font-bold pt-1"><dt>לתשלום</dt><dd dir="ltr">{ils(data.due)}</dd></div>}
              </dl>
            </div>

            <div className="px-6 pt-3 pb-6 space-y-3">
              {checking && <p className="text-center text-sm text-muted">מאמתים את התשלום מול חברת האשראי…</p>}
              {!checking && paidNow && (
                <div className="rounded-xl bg-on-bg text-on px-4 py-3 text-sm text-center">
                  <b>התשלום התקבל, תודה!</b>
                  {data.payment.doc_url && <div className="mt-1"><a className="underline" href={data.payment.doc_url} target="_blank" rel="noreferrer">להורדת החשבונית</a></div>}
                </div>
              )}
              {!checking && failedNow && !settled && (
                <p className="rounded-xl bg-off-bg text-off px-4 py-3 text-sm text-center">התשלום לא אושר על ידי חברת האשראי. אפשר לנסות שוב; אם בכל זאת חויבתם — צרו קשר ונבדוק.</p>
              )}
              {!checking && back === 'ok' && !paidNow && !failedNow && !settled && (
                <p className="rounded-xl bg-[#FEF4D6] text-[#92400E] px-4 py-3 text-sm text-center">התשלום עדיין לא אושר. אם חויבתם — האישור יתעדכן בדקות הקרובות; אין צורך לשלם שוב.</p>
              )}
              {!checking && (back === 'fail' || back === 'cancel') && !settled && (
                <p className="rounded-xl bg-off-bg text-off px-4 py-3 text-sm text-center">{back === 'cancel' ? 'התשלום בוטל.' : 'התשלום לא עבר.'} לא בוצע חיוב — אפשר לנסות שוב.</p>
              )}
              {error && data && <p className="text-off text-sm text-center">{String(error.message || error)}</p>}
              {data.cancelled ? <p className="text-center text-sm text-muted">ההזמנה בוטלה.</p> : data.card_off && !settled ? (
                <p className="rounded-xl bg-[#FEF4D6] text-[#92400E] px-4 py-3 text-sm text-center">תשלום בכרטיס אשראי אינו זמין כרגע. לתשלום צרו קשר עם זימנא: 04-3131481.</p>
              ) : !settled && !checking && (back !== 'ok' || failedNow) && (
                <button onClick={pay} disabled={busy}
                  className="w-full h-12 rounded-full bg-accent text-white font-semibold text-[15px] cursor-pointer hover:bg-accent-dk disabled:opacity-60 transition-colors">
                  {busy ? 'פותח דף תשלום…' : `לתשלום מאובטח · ${ils(data.due)}`}
                </button>
              )}
              {!settled && !data.cancelled && !data.card_off && data.max_payments > 1 && <p className="text-xs text-center">אפשר לחלק את התשלום עד {data.max_payments} תשלומים — בוחרים בדף התשלום.</p>}
              {!settled && !data.card_off && <p className="text-[11px] text-muted text-center leading-relaxed">התשלום מתבצע בדף מאובטח של קארדקום. פרטי הכרטיס אינם נשמרים אצלנו. חשבונית תישלח לאחר התשלום.</p>}
            </div>
          </>
        )}
      </div>
      {tokens.user && <a href="/order" className="mt-5 text-white/90 text-sm underline">חזרה להזמנות שלי</a>}
      <p className="mt-6 text-white/60 text-xs">זימנא · 04-3131481</p>
    </div>
  );
}
