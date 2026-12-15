// סגירת תקופה — before a VAT period is reported: what is still missing in Zimna, and
// the totals to compare with Sumit. Nothing is reported from here; the reports are
// filed from Sumit. Incomes GREEN, expenses RED (the money-color convention).
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminApi } from '../api.js';
import { Card, Badge, ErrorNote, useAsync, FilterSelect } from '../ui.jsx';

const C_INCOME = '#006e00';
const C_EXPENSE = '#e11d48';
const nis = (n) => '₪' + Number(n || 0).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const heDate = (s) => (s ? String(s).slice(0, 10).split('-').reverse().join('/') : '—');
const METHODS = { cash: 'מזומן', transfer: 'העברה', bit: 'ביט', credit: 'אשראי', check: "צ'ק", other: 'אחר' };

function Section({ title, count, ok, children, hint }) {
  return (
    <Card>
      <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
        <h3 className="font-bold">{title}</h3>
        <Badge ok={count === 0}>{count === 0 ? ok : count}</Badge>
      </div>
      {hint && count > 0 && <div className="text-muted text-xs mb-2">{hint}</div>}
      {count > 0 && children}
    </Card>
  );
}
const Rows = ({ children }) => <div className="divide-y divide-line text-sm">{children}</div>;
const Row = ({ children }) => <div className="py-1.5 flex items-center justify-between gap-2 flex-wrap">{children}</div>;

export default function PeriodClose() {
  const [key, setKey] = useState('');
  const [data, setData] = useState(null);
  const { error, run, setError } = useAsync();

  useEffect(() => {
    run(async () => {
      const p = data?.periods?.find((x) => x.key === key);
      setData(await adminApi.get(`/finance/period-close${p ? `?from=${p.from}&to=${p.to}` : ''}`));
    }).catch(setError);
  }, [key]);

  if (!data) return <div className="space-y-4"><h2 className="font-bold text-xl">סגירת תקופה</h2><ErrorNote error={error} /></div>;
  const { period, income, expenses, vat, todo } = data;
  const linkLeft = data.tax_link_until ? Math.round((new Date(data.tax_link_until) - new Date(data.today)) / 86_400_000) : null;

  return (
    <div className="space-y-4">
      <h2 className="font-bold text-xl">סגירת תקופה</h2>
      <div className="flex gap-2 items-center flex-wrap">
        <FilterSelect className="py-2 text-sm w-56" value={key || data.periods[0].key} onChange={(e) => setKey(e.target.value)}>
          {data.periods.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
        </FilterSelect>
        <span className="text-muted text-sm">{heDate(period.from)} – {heDate(period.to)} · דיווח {data.months === 1 ? 'חודשי' : 'דו־חודשי'}</span>
      </div>
      <ErrorNote error={error} />

      <Card className={data.open === 0 ? 'border-on' : ''}>
        <div className="font-bold">{data.open === 0 ? '✓ אין פריטים פתוחים לתקופה הזאת בזימנא' : `${data.open} פריטים פתוחים לפני הדיווח`}</div>
        <div className="text-muted text-sm">הדיווח עצמו (מע״מ, מקדמות) נעשה מסאמיט. הדף הזה בודק רק שכל מה שעבר דרך זימנא רשום.</div>
      </Card>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card className="text-center">
          <div className="text-2xl font-bold" dir="ltr">{nis(income.total)}</div>
          <div className="text-muted text-sm flex items-center justify-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: C_INCOME }} />תקבולים ({income.count})</div>
        </Card>
        <Card className="text-center">
          <div className="text-2xl font-bold" dir="ltr">{nis(income.invoiced)}</div>
          <div className="text-muted text-sm">מתוכם עם חשבונית</div>
        </Card>
        <Card className="text-center">
          <div className="text-2xl font-bold" dir="ltr">{nis(expenses.total)}</div>
          <div className="text-muted text-sm flex items-center justify-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: C_EXPENSE }} />חשבוניות ספקים ({expenses.count})</div>
        </Card>
        <Card className="text-center">
          <div className="text-2xl font-bold" dir="ltr">{nis(expenses.in_sumit)}</div>
          <div className="text-muted text-sm">מתוכן בסאמיט</div>
        </Card>
      </div>
      {income.credited_count > 0 && <div className="text-muted text-sm">בתקופה בוטלו {income.credited_count} חשבוניות על סך {nis(income.credited_total)} (חשבוניות זיכוי).</div>}

      <Section title="תקבולים בלי חשבונית" count={todo.no_invoice.length} ok="הכול עם חשבונית" hint="פותחים את ההזמנה ומפיקים את החשבונית מהשורה של התשלום.">
        <Rows>{todo.no_invoice.map((p) => (
          <Row key={p.id}>
            <span>{heDate(p.paid_on)} · <Link className="text-accent font-medium" to={`/admin/crm?open=${p.lead_id}`}>{p.customer}</Link> · {METHODS[p.method] || p.method}{p.doc_type === 'issuing' ? ' · הפקה לא הושלמה' : ''}</span>
            <b dir="ltr" style={{ color: C_INCOME }}>{nis(p.amount)}</b>
          </Row>
        ))}</Rows>
      </Section>

      <Section title="ביטולי חשבונית שלא הושלמו" count={todo.stuck_credits.length} ok="אין" hint="פותחים את ההזמנה ולוחצים שוב על ״ביטול לא הושלם״ — המערכת בודקת בסאמיט לפני ניסיון נוסף.">
        <Rows>{todo.stuck_credits.map((p) => (
          <Row key={p.id}><span><Link className="text-accent font-medium" to={`/admin/crm?open=${p.lead_id}`}>{p.customer}</Link> · חשבונית {p.doc_number}</span><b dir="ltr">{nis(p.amount)}</b></Row>
        ))}</Rows>
      </Section>

      <Section title="חשבוניות ספקים שממתינות לאישור" count={todo.drafts.length} ok="אין" hint="כל הממתינות, גם מתקופות אחרות.">
        <Rows>{todo.drafts.map((r) => (
          <Row key={r.id}><span>{heDate(r.invoice_date)} · {r.supplier_name || 'לא זוהה'}{r.invoice_number ? ` · ${r.invoice_number}` : ''}</span><b dir="ltr">{r.amount == null ? '—' : nis(r.amount)}</b></Row>
        ))}</Rows>
        <Link className="text-accent text-sm font-medium" to="/admin/supplier-invoices">לדף חשבוניות ספקים ←</Link>
      </Section>

      {data.sumit && (
        <Section title="חשבוניות ספקים מאושרות שאינן בסאמיט" count={todo.not_in_sumit.length} ok="הכול בסאמיט" hint="עד סוף התקופה. חשבונית שטרם שולמה נשלחת לסאמיט אחרי שמסמנים איך שולמה.">
          <Rows>{todo.not_in_sumit.map((r) => (
            <Row key={r.id}>
              <span>{heDate(r.invoice_date)} · {r.supplier_name}{r.invoice_number ? ` · ${r.invoice_number}` : ''} · {r.sumit_status === 'failed' ? `נדחתה: ${r.sumit_error || ''}` : r.sumit_status === 'issuing' ? 'שליחה לא הושלמה' : r.paid_method ? 'לא נשלחה' : 'טרם שולמה'}</span>
              <b dir="ltr" style={{ color: C_EXPENSE }}>{nis(r.amount)}</b>
            </Row>
          ))}</Rows>
          <Link className="text-accent text-sm font-medium" to="/admin/supplier-invoices">לדף חשבוניות ספקים ←</Link>
        </Section>
      )}

      <Section title="הוצאות קבועות בלי חשבונית" count={todo.missing_recurring.length} ok="לכולן יש חשבונית" hint="הוצאה קבועה מדף «הכנסות והוצאות» שלא שויכה אליה חשבונית ספק לחודש (או לשנה) שלה. מעלים את החשבונית ובוחרים בה את ההוצאה הקבועה.">
        <Rows>{todo.missing_recurring.map((m) => (
          <Row key={`${m.rule_id}-${m.due}`}><span>{heDate(m.due)} · {m.title}{m.category ? ` · ${m.category}` : ''} · {m.recurrence === 'monthly' ? 'חודשי' : 'שנתי'}</span><b dir="ltr" style={{ color: C_EXPENSE }}>{nis(m.amount)}</b></Row>
        ))}</Rows>
      </Section>

      <Card>
        <h3 className="font-bold mb-2">הערכת מע״מ לתקופה</h3>
        <Rows>
          <Row><span>מע״מ עסקאות (מתוך תקבולים עם חשבונית)</span><b dir="ltr">{nis(vat.output)}</b></Row>
          <Row><span>מע״מ תשומות (כפי שנקרא מחשבוניות הספקים)</span><b dir="ltr">{nis(vat.input)}</b></Row>
          <Row><span className="font-bold">{vat.payable >= 0 ? 'לתשלום (הערכה)' : 'להחזר (הערכה)'}</span><b dir="ltr">{nis(Math.abs(vat.payable))}</b></Row>
        </Rows>
        <div className="text-muted text-xs mt-2">
          הערכה גסה בלבד, לפי {Math.round(vat.rate * 100)}% — לא חישוב מס. היא אינה מביאה בחשבון הוצאות שקיזוז המע״מ שלהן מוגבל (רכב, טלפון וכדומה), הוצאות שלא הועלו לזימנא, או חשבוניות שהופקו ישירות בסאמיט. המספר הקובע הוא דוח המע״מ בסאמיט.
        </div>
      </Card>

      <Card>
        <h3 className="font-bold mb-2">בסאמיט</h3>
        <div className="text-sm space-y-1">
          <div>1. בהנהלת החשבונות: ״יבוא הכנסות מהעסק״ ו״יבוא מסמכי הוצאות מהעסק״, ואז התאמות בנקים ואשראי.</div>
          <div>2. דיווחים ← דיווח מע״מ, ודיווח מקדמות מס הכנסה.</div>
          <a className="text-accent font-medium inline-block" href="https://app.sumit.co.il/" target="_blank" rel="noreferrer">פתיחת סאמיט ←</a>
        </div>
        {data.tax_link_until && (
          <div className={`text-sm mt-2 ${linkLeft != null && linkLeft <= 14 ? 'text-off' : 'text-muted'}`}>
            החיבור של סאמיט לרשות המסים בתוקף עד {heDate(data.tax_link_until)}{linkLeft != null && linkLeft >= 0 ? ` (עוד ${linkLeft} ימים)` : linkLeft != null ? ' — פג!' : ''}.
          </div>
        )}
      </Card>
    </div>
  );
}
