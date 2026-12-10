import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { publicApi, tokens } from './api.js';
import { Wordmark } from './ui.jsx';
import { Printer, MousePointerClick } from 'lucide-react';

// The customer's price-quote page (הצעת מחיר) — reached from the link the office
// sends (no login; the link's token is the key). One document sheet, laid out like
// the proforma (חשבון עסקה) the customer gets from us: the business letterhead with
// the logo, "לכבוד", the date, the title with the quote number, the items table
// (description / quantity / unit price / total), the totals with the VAT breakdown
// and the boxed grand total — and, where the proforma has its "pay here" button, the
// "approve" button. Approving (after a second, explicit press) turns the quote into
// an order; nothing is charged here. Prints as the sheet alone (A4).
const money = (n) => Number(n || 0).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ils = (n) => `₪${money(n)}`;
const fmtDT = (d) => (d ? new Date(d).toLocaleString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '');
const fmtYmd = (s) => (s ? s.split('-').reverse().join('/') : '');

function TotalRow({ label, value, shade }) {
  return (
    <div className={`flex justify-between gap-3 px-2 py-2 ${shade ? 'bg-[#F7F8F8]' : ''}`}>
      <span>{label}</span><span dir="ltr">{value}</span>
    </div>
  );
}

export default function Quote() {
  const { token } = useParams();
  const [sp] = useSearchParams();
  const preview = sp.get('preview') === '1'; // the office's own "הצג" link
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
      setData(await publicApi.post(`/quote/${token}/approve`, { version: data.version })); // what this page showed — a quote edited since is refused
      setJustApproved(true); setConfirm(false);
    } catch (e) {
      setError(e);
      setConfirm(false); // whatever comes back is read again before it can be approved
      // The quote may have changed under the customer (approved elsewhere, cancelled, expired).
      publicApi.get(`/quote/${token}`).then(setData).catch(() => {});
    }
    setBusy(false);
  };

  const open = data?.state === 'open';
  // The lines of the table: the catalog items, or the description as one line.
  const rows = data ? (data.items || [{ label: data.description, qty: 1, unit: data.amount, total: data.amount }]) : [];
  const listTotal = data ? data.amount + (data.discount || 0) : 0;
  const vat = data ? Number(data.vat_percent) : 0;
  const net = data ? Math.round((data.amount / (1 + vat / 100)) * 100) / 100 : 0;
  const b = data?.business || {};

  return (
    <div className="quote-page min-h-screen flex flex-col items-center px-3 py-6 print:p-0 print:min-h-0">
      <div className="quote-sheet w-full max-w-[820px] bg-white shadow-[0_4px_24px_rgba(0,0,0,.14)] print:shadow-none print:max-w-none">
        {!data && !error && <p className="p-8 text-center text-muted">טוען…</p>}
        {error && !data && (
          <p className="p-8 text-center text-off">
            {error.status === 404 ? 'הקישור אינו תקין או שהצעת המחיר הוסרה.' : 'לא הצלחנו לטעון את הדף כרגע. נסו לרענן בעוד רגע.'}
          </p>
        )}

        {data && (
          <div className="px-5 sm:px-8 pt-6 pb-5 text-[14px]">
            {/* letterhead: the business on the right, the logo on the left */}
            <div className="flex items-start justify-between gap-4 pb-4 border-b-2 border-[#5F7880]">
              <div className="min-w-0">
                <div className="q-teal font-bold text-[22px] sm:text-[28px] leading-tight break-words">{b.name}</div>
                <div className="mt-1 leading-snug">
                  {b.address && <div>{b.address}</div>}
                  {b.phone && <div dir="ltr" className="text-right">{b.phone}</div>}
                  {b.tax_id && <div className="text-muted">ח.פ. {b.tax_id}</div>}
                </div>
              </div>
              <div className="shrink-0 hidden min-[420px]:block"><Wordmark size={84} tagline /></div>
              <div className="shrink-0 min-[420px]:hidden"><Wordmark size={54} tagline /></div>
            </div>

            {/* who it is for · when */}
            <div className="flex items-start justify-between gap-4 pt-3">
              <div className="min-w-0">
                <div className="q-teal font-bold text-[16px]">לכבוד:</div>
                <div className="break-words">{data.name}</div>
                {data.email && <div dir="ltr" className="text-right break-all">{data.email}</div>}
              </div>
              <div className="shrink-0 text-left">
                <div className="text-muted text-[12px]">תאריך</div>
                <div dir="ltr">{fmtDT(data.created_at)}</div>
                {data.valid_until && (
                  <>
                    <div className="text-muted text-[12px] mt-2">בתוקף עד</div>
                    <div dir="ltr">{fmtYmd(data.valid_until)}</div>
                  </>
                )}
              </div>
            </div>

            <h1 className={`q-teal font-bold text-[20px] text-center mt-6 ${data.items ? 'mb-1' : 'mb-4'}`}>הצעת מחיר {data.number}</h1>
            {/* the office's own wording — with catalog lines in the table it would otherwise not be on the sheet */}
            {data.items && <p className="text-center mb-4 break-words">{data.description}</p>}

            <table>
              <thead>
                <tr>
                  <th className="text-right px-2 py-2">תאור</th>
                  <th className="text-left px-2 py-2 w-[52px]">כמות</th>
                  <th className="text-left px-2 py-2 w-[86px] whitespace-nowrap">מחיר יחידה</th>
                  <th className="text-left px-2 py-2 w-[86px]">סה״כ</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((it, i) => (
                  <tr key={i}>
                    <td className="text-right px-2 py-2.5 break-words">{it.label}</td>
                    <td className="text-left px-2 py-2.5" dir="ltr">{money(it.qty)}</td>
                    <td className="text-left px-2 py-2.5" dir="ltr">{money(it.unit)}</td>
                    <td className="text-left px-2 py-2.5" dir="ltr">{money(it.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* totals — the half of the sheet under the numbers, as on the proforma */}
            <div className="flex justify-end mt-3">
              <div className="w-full sm:w-1/2">
                <TotalRow label="סה״כ" value={ils(listTotal)} />
                {data.discount > 0 && <TotalRow label="הנחה" value={`-${ils(data.discount)}`} shade />}
                <TotalRow label="חייב במע״מ" value={ils(net)} shade={!(data.discount > 0)} />
                <TotalRow label={`מע״מ ${money(vat)}%`} value={ils(data.amount - net)} shade={data.discount > 0} />
                <div className="flex items-stretch border-t-2 border-[#2E4D56] font-bold text-[16px]">
                  <span className="flex-1 px-2 py-2">סה״כ שקל</span>
                  <span className="q-total px-4 py-2 min-w-[120px] text-left" dir="ltr">{ils(data.amount)}</span>
                </div>
              </div>
            </div>

            {data.notes && <p className="mt-5 break-words"><b>הערות: </b>{data.notes}</p>}

            {/* the state of the quote, and the customer's answer */}
            <div className="mt-6 space-y-3">
              {data.state === 'approved' && (
                <div className="rounded-xl bg-on-bg text-on px-4 py-3 text-center">
                  <b>{justApproved ? 'ההצעה אושרה, תודה!' : 'ההצעה אושרה.'}</b>
                  <div className="mt-0.5">{data.order_cancelled
                    ? `ההזמנה שנפתחה מההצעה (מספר ${data.order_id}) בוטלה. לפרטים: ${b.phone}.`
                    : <>{data.order_id ? `נפתחה הזמנה מספר ${data.order_id}.` : ''}{!data.pay_path && ' נציג זימנא יצור איתכם קשר להמשך.'}</>}</div>
                </div>
              )}
              {data.state === 'expired' && <p className="rounded-xl bg-[#FEF4D6] text-[#92400E] px-4 py-3 text-center">תוקף ההצעה פג. לקבלת הצעה מעודכנת: {b.phone}.</p>}
              {data.state === 'cancelled' && <p className="rounded-xl bg-surface2 text-muted px-4 py-3 text-center">הצעת המחיר בוטלה.</p>}
              {error && <p className="text-off text-center print:hidden">{String(error.message || error)}</p>}

              <div className="print:hidden flex flex-col items-center gap-3">
                {data.state === 'approved' && data.pay_path && (
                  <a href={data.pay_path} className="inline-flex items-center gap-2 rounded-full border-2 border-[#3F6E8C] text-[#2F5D7A] px-6 h-12 text-[18px] hover:bg-[#F1F6F9]">
                    <MousePointerClick size={22} />לתשלום לחץ כאן
                  </a>
                )}
                {open && !data.sent && (
                  <p className="rounded-xl bg-surface2 text-muted px-4 py-3 text-center">
                    {preview ? 'תצוגה מקדימה — ההצעה טרם נשלחה ללקוח, ואי אפשר לאשר אותה מכאן.' : `לאישור ההצעה צרו קשר עם זימנא: ${b.phone}.`}
                  </p>
                )}
                {/* the office looking at a sent quote: a look, never an approval in the customer's name */}
                {open && data.sent && preview && <p className="rounded-xl bg-surface2 text-muted px-4 py-3 text-center">תצוגה מקדימה — כך הלקוח רואה את ההצעה. הפיכה להזמנה נעשית מכרטיס הלקוח.</p>}
                {open && data.sent && !preview && !confirm && (
                  <button onClick={() => { setError(null); setConfirm(true); }}
                    className="inline-flex items-center gap-2 rounded-full border-2 border-[#3F6E8C] text-[#2F5D7A] px-6 h-12 text-[18px] cursor-pointer hover:bg-[#F1F6F9]">
                    <MousePointerClick size={22} />לאישור ההצעה לחץ כאן
                  </button>
                )}
                {open && data.sent && !preview && confirm && (
                  <div className="w-full max-w-md rounded-xl border border-line px-4 py-3 space-y-3">
                    <p>לאשר את ההצעה? תיפתח הזמנה על סך <b dir="ltr">{ils(data.amount)}</b> כולל מע״מ. בשלב הזה לא מתבצע חיוב.</p>
                    <div className="flex gap-2">
                      <button onClick={approve} disabled={busy}
                        className="flex-1 h-11 rounded-full bg-accent text-white font-semibold cursor-pointer hover:bg-accent-dk disabled:opacity-60 transition-colors">
                        {busy ? 'מאשר…' : 'כן, מאשר/ת'}
                      </button>
                      <button onClick={() => setConfirm(false)} disabled={busy}
                        className="flex-1 h-11 rounded-full border border-line cursor-pointer hover:bg-surface2">ביטול</button>
                    </div>
                  </div>
                )}
              </div>
            </div>

          </div>
        )}
      </div>

      {data && (
        <button onClick={() => window.print()}
          className="print:hidden mt-4 inline-flex items-center justify-center gap-1.5 h-10 px-5 rounded-full border border-line bg-white text-sm cursor-pointer hover:bg-surface2">
          <Printer size={15} />הדפסה / שמירה כ-PDF
        </button>
      )}
      {tokens.user && <a href="/order" className="print:hidden mt-4 text-accent-dk text-sm underline">חזרה להזמנות שלי</a>}
    </div>
  );
}
