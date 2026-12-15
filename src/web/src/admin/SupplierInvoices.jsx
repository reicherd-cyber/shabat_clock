// חשבוניות ספקים — the invoices the company RECEIVES. One way in: upload the file here.
// It is read automatically, checked and approved by a person, and from then on it lives
// in Zimna (this list + the file), in the finance ledger (an expense) and in SUMIT.
// Expenses are RED everywhere (the money-color convention of the finance pages).
import { useEffect, useRef, useState } from 'react';
import { adminApi, tokens } from '../api.js';
import { Card, Button, Input, Select, Badge, Modal, ErrorNote, useAsync, RangeFilter, rangeBounds, ymdLocal, FilterSelect, useSort, SortTh } from '../ui.jsx';

const C_EXPENSE = '#e11d48';
const fmtNis = (n) => (n == null || n === '' ? '—' : '₪' + Number(n).toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const PERIOD_KEYS = ['today', 'yesterday', '7d', '30d', 'month', '3m', '6m', '12m', 'year', 'all', 'custom'];
const SUMIT_HE = { none: 'לא נשלח', issuing: 'לא הושלם', sent: 'נרשם בסאמיט', failed: 'נדחה' };
const FIELDS = ['supplier_name', 'supplier_tax_id', 'invoice_number', 'invoice_date', 'amount', 'vat', 'category', 'note', 'paid_method', 'paid_on', 'recurring_id'];
const formOf = (r) => Object.fromEntries(FIELDS.map((k) => [k, r[k] ?? '']));
const bodyOf = (f) => ({ ...f, amount: f.amount === '' ? null : Number(f.amount), vat: f.vat === '' ? null : Number(f.vat), recurring_id: f.recurring_id === '' ? null : Number(f.recurring_id) });

function periodBounds(period, fromDate, toDate) {
  const b = rangeBounds(period, { fromDate, toDate });
  const out = {};
  if (b.from) out.from = ymdLocal(b.from);
  if (b.to) out.to = ymdLocal(b.to);
  return out;
}

async function fetchFile(id, f = 0) {
  const res = await fetch(`/api/v1/admin/finance/invoices/${id}/file${f ? `?f=${f}` : ''}`, { headers: { Authorization: `Bearer ${tokens.admin}` } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({})))?.error?.message || `HTTP ${res.status}`);
  return URL.createObjectURL(await res.blob());
}

// A labelled field: the label stays visible after the field is filled.
function F({ label, children }) {
  return <label className="block flex-1 min-w-36 text-xs text-muted">{label}<div className="mt-0.5 text-base text-ink">{children}</div></label>;
}

function SumitBadge({ r }) {
  if (r.status !== 'approved') return <span className="text-muted">—</span>;
  if (r.sumit_status === 'none' && !r.paid_method) return <span className="text-muted text-xs">ממתין לתשלום</span>;
  return <Badge ok={r.sumit_status === 'sent'}>{SUMIT_HE[r.sumit_status]}{r.sumit_status === 'sent' && r.sumit_mode === 'test' ? ' · בדיקה' : ''}</Badge>;
}

export default function SupplierInvoices() {
  const [period, setPeriod] = useState('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [fSumit, setFSumit] = useState('');
  const [fPaid, setFPaid] = useState('');
  const [fCategory, setFCategory] = useState('');
  const [search, setSearch] = useState('');
  const [showDeleted, setShowDeleted] = useState(false);
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(null);       // the row in the edit dialog
  const [form, setForm] = useState(null);
  const [fileUrl, setFileUrl] = useState(null);
  const [confirm, setConfirm] = useState(null); // 'approve' | 'delete'
  const [notice, setNotice] = useState(null);   // { ok, text } after an action
  const [uploading, setUploading] = useState(null); // { done, total }
  const fileInput = useRef(null);
  const { busy, error, run, setError } = useAsync();

  const refresh = async () => {
    const b = periodBounds(period, fromDate, toDate);
    const q = new URLSearchParams();
    if (b.from) q.set('from', b.from);
    if (b.to) q.set('to', b.to);
    if (fStatus) q.set('status', fStatus);
    if (fSumit) q.set('sumit', fSumit);
    if (fPaid) q.set('paid', fPaid);
    if (fCategory) q.set('category', fCategory);
    if (search) q.set('q', search);
    if (showDeleted) q.set('deleted', '1');
    setData(await adminApi.get(`/finance/invoices${q.size ? `?${q}` : ''}`));
  };
  useEffect(() => {
    const t = setTimeout(() => { run(refresh).catch(setError); }, search ? 400 : 0);
    return () => clearTimeout(t);
  }, [period, fromDate, toDate, fStatus, fSumit, fPaid, fCategory, search, showDeleted]);

  const filtering = fStatus || fSumit || fPaid || fCategory || search || period !== 'all';
  const sort = useSort();
  const rows = sort.apply(data?.rows || [], {
    date: (r) => r.invoice_date || '', supplier: (r) => r.supplier_name || '', number: (r) => r.invoice_number || '',
    category: (r) => r.category || '', amount: (r) => Number(r.amount) || 0, status: (r) => r.status, sumit: (r) => r.sumit_status,
  });
  const total = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  const waiting = rows.filter((r) => r.status === 'draft').length;
  const unsent = rows.filter((r) => r.status === 'approved' && r.sumit_status !== 'sent').length;
  const methods = data?.methods || {};
  const sumitOn = Boolean(data?.sumit?.on);

  const show = (r) => {
    setOpen(r); setForm(formOf(r)); setNotice(null); setConfirm(null);
    setFileUrl((u) => { if (u) URL.revokeObjectURL(u); return null; });
    fetchFile(r.id).then(setFileUrl).catch(() => setFileUrl(null));
    // the full row: every file of the invoice (an invoice and its receipt are one row)
    adminApi.get(`/finance/invoices/${r.id}`).then((full) => setOpen((o) => (o && o.id === r.id ? { ...o, files: full.files } : o))).catch(() => {});
  };
  const close = () => { setOpen(null); setForm(null); setConfirm(null); setFileUrl((u) => { if (u) URL.revokeObjectURL(u); return null; }); };
  const openUrl = (url) => { const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.click(); };
  const openFile = (f = 0) => {
    if (!f) { if (fileUrl) openUrl(fileUrl); return; }
    fetchFile(open.id, f).then((url) => { openUrl(url); setTimeout(() => URL.revokeObjectURL(url), 60_000); }).catch(setError);
  };

  const pick = (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    run(async () => {
      let last = null; const problems = [];
      setUploading({ done: 0, total: files.length });
      for (let i = 0; i < files.length; i++) {
        const res = await fetch(`/api/v1/admin/finance/invoices/upload?name=${encodeURIComponent(files[i].name)}`, {
          method: 'POST', headers: { Authorization: `Bearer ${tokens.admin}`, 'Content-Type': 'application/octet-stream' }, body: files[i],
        });
        const body = await res.json().catch(() => ({}));
        if (res.ok) last = body; else problems.push(`${files[i].name}: ${body?.error?.message || `HTTP ${res.status}`}`);
        setUploading({ done: i + 1, total: files.length });
      }
      setUploading(null);
      await refresh();
      if (files.length === 1 && last) { show(last); if (last.merged) setNotice({ ok: true, text: `הקובץ צורף לחשבונית הזאת, שכבר קיימת (אותו ספק ואותו מספר חשבונית) — לא נפתחה שורה נוספת.` }); }
      if (problems.length) throw new Error(problems.join(' · '));
    }).catch((err) => { setUploading(null); setError(err); });
  };

  const set = (k) => (ev) => setForm((f) => ({ ...f, [k]: ev.target.value }));
  const after = async (r, note) => { await refresh(); setOpen(r); setForm(formOf(r)); setNotice(note); setConfirm(null); };
  const save = () => run(async () => { const r = await adminApi.patch(`/finance/invoices/${open.id}`, bodyOf(form)); await after(r, { ok: true, text: 'נשמר' }); });
  const reread = () => run(async () => { const r = await adminApi.post(`/finance/invoices/${open.id}/read`, {}); await after(r, { ok: r.ai_status === 'read', text: r.ai_status === 'read' ? 'הפרטים נקראו מחדש מהקובץ' : (r.ai_note || 'הקריאה נכשלה') }); });
  const approve = () => run(async () => {
    const out = await adminApi.post(`/finance/invoices/${open.id}/approve`, bodyOf(form));
    await after(out.invoice, { ok: out.sumit === 'sent' || out.sumit === 'skipped', text: `החשבונית אושרה ונכנסה להוצאות. ${out.message || ''}` });
  });
  const send = () => run(async () => {
    const out = await adminApi.post(`/finance/invoices/${open.id}/send`, {});
    await after(out.invoice, { ok: out.sumit === 'sent', text: out.message || '' });
  });
  const doDelete = () => run(async () => { await adminApi.del(`/finance/invoices/${open.id}`); close(); await refresh(); });
  const restore = (r) => run(async () => { await adminApi.post(`/finance/invoices/${r.id}/restore`, {}); await refresh(); });

  const locked = open && ['sent', 'issuing'].includes(open.sumit_status); // Sumit already holds these details
  const dirty = open && form && FIELDS.some((k) => String(form[k] ?? '') !== String(open[k] ?? ''));
  const canApprove = form && form.supplier_name && form.invoice_date && Number(form.amount) > 0 && form.category;

  return (
    <div className="space-y-4">
      <h2 className="font-bold text-xl">חשבוניות ספקים</h2>
      <div className="flex gap-2 items-center flex-wrap">
        <RangeFilter value={period} onChange={setPeriod} keys={PERIOD_KEYS}
          custom={{ fromDate, toDate }} onCustom={(p) => { if ('fromDate' in p) setFromDate(p.fromDate); if ('toDate' in p) setToDate(p.toDate); }} />
        <FilterSelect className="py-2 text-sm w-36" value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">כל המצבים</option><option value="draft">ממתינות לאישור</option><option value="approved">מאושרות</option>
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-36" value={fSumit} onChange={(e) => setFSumit(e.target.value)}>
          <option value="">סאמיט — הכול</option>
          {Object.entries(SUMIT_HE).map(([v, he]) => <option key={v} value={v}>{he}</option>)}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-32" value={fPaid} onChange={(e) => setFPaid(e.target.value)}>
          <option value="">שולם / לא שולם</option><option value="yes">שולם</option><option value="no">טרם שולם</option>
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-40" value={fCategory} onChange={(e) => setFCategory(e.target.value)}>
          <option value="">כל הקטגוריות</option>
          {(data?.categories || []).map((c) => <option key={c} value={c}>{c}</option>)}
        </FilterSelect>
        <Input className="w-48 py-2 text-sm" placeholder="חיפוש ספק / מספר / ח.פ" value={search} onChange={(e) => setSearch(e.target.value)} />
        {filtering && (
          <Button variant="ghost" onClick={() => { setPeriod('all'); setFromDate(''); setToDate(''); setFStatus(''); setFSumit(''); setFPaid(''); setFCategory(''); setSearch(''); }}>נקה סינון</Button>
        )}
      </div>
      <ErrorNote error={error} />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card className="text-center"><div className="text-2xl font-bold">{rows.length}</div><div className="text-muted text-sm">חשבוניות</div></Card>
        <Card className="text-center">
          <div className="text-2xl font-bold" dir="ltr">{fmtNis(total)}</div>
          <div className="text-muted text-sm flex items-center justify-center gap-1.5"><span className="w-2.5 h-2.5 rounded-[3px]" style={{ background: C_EXPENSE }} />סה״כ הוצאות</div>
        </Card>
        <Card className="text-center cursor-pointer" onClick={() => setFStatus('draft')}><div className="text-2xl font-bold">{waiting}</div><div className="text-muted text-sm">ממתינות לאישור</div></Card>
        <Card className="text-center"><div className="text-2xl font-bold">{unsent}</div><div className="text-muted text-sm">מאושרות שלא בסאמיט</div></Card>
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <h3 className="font-bold">{showDeleted ? 'חשבוניות שנמחקו' : 'כל החשבוניות'} <span className="text-muted font-normal text-sm">({rows.length})</span></h3>
        <div className="flex items-center gap-3 flex-wrap">
          <label className="text-muted text-sm flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showDeleted} onChange={(e) => setShowDeleted(e.target.checked)} />הצג מחוקים
          </label>
          <input ref={fileInput} type="file" multiple accept="application/pdf,image/jpeg,image/png,image/webp" className="hidden" onChange={pick} />
          <Button disabled={busy} onClick={() => fileInput.current?.click()}>
            {uploading ? `מעלה וקורא… ${uploading.done}/${uploading.total}` : '+ העלאת חשבונית'}
          </Button>
        </div>
      </div>
      <Card flush className="table-scroll">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-right text-muted border-b border-line">
              <th className="p-2 font-normal">#</th><SortTh k="date" sort={sort} className="p-2!">תאריך</SortTh><SortTh k="supplier" sort={sort} className="p-2!">ספק</SortTh>
              <SortTh k="number" sort={sort} className="p-2!">מס׳ חשבונית</SortTh><SortTh k="category" sort={sort} className="p-2!">קטגוריה</SortTh>
              <SortTh k="amount" sort={sort} className="p-2!">סכום</SortTh><th className="p-2 font-normal">תשלום</th>
              <SortTh k="status" sort={sort} className="p-2!">מצב</SortTh><SortTh k="sumit" sort={sort} className="p-2!">סאמיט</SortTh><th className="p-2"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={`border-b border-line last:border-0 ${r.deleted_at ? 'opacity-50' : ''}`}>
                <td className="p-2 text-muted">{r.id}</td>
                <td className="p-2 whitespace-nowrap">{r.invoice_date || <span className="text-muted">—</span>}</td>
                <td className="p-2">
                  {r.supplier_name || <span className="text-muted">לא זוהה</span>}
                  {Number(r.extra_files) > 0 && <span className="text-muted text-xs"> · {Number(r.extra_files) + 1} קבצים</span>}
                  {(r.dup_ids || []).length > 0 && <span className="block text-off text-xs">אולי כפולה של #{r.dup_ids.join(', #')}</span>}
                  {r.note && <span className="block text-muted text-xs">{r.note}</span>}
                </td>
                <td className="p-2" dir="ltr" style={{ textAlign: 'right' }}>{r.invoice_number || '—'}</td>
                <td className="p-2">{r.category || '—'}</td>
                <td className="p-2 whitespace-nowrap" dir="ltr" style={{ fontVariantNumeric: 'tabular-nums', textAlign: 'right' }}>{fmtNis(r.amount)}</td>
                <td className="p-2 whitespace-nowrap">{r.paid_method ? methods[r.paid_method] : <span className="text-muted">טרם שולם</span>}</td>
                <td className="p-2"><Badge ok={r.status === 'approved'}>{r.status === 'approved' ? 'מאושרת' : 'ממתינה'}</Badge></td>
                <td className="p-2"><SumitBadge r={r} /></td>
                <td className="p-2 whitespace-nowrap">
                  {r.deleted_at
                    ? <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={busy} onClick={() => restore(r)}>שחזור</Button>
                    : <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={busy} onClick={() => show(r)}>פתח</Button>}
                </td>
              </tr>
            ))}
            {data && rows.length === 0 && (
              <tr><td colSpan={10} className="p-6 text-center text-muted">{filtering || showDeleted ? 'אין חשבוניות שמתאימות לסינון' : 'אין חשבוניות עדיין — לחצו «+ העלאת חשבונית»'}</td></tr>
            )}
          </tbody>
        </table>
      </Card>

      <Modal open={!!open} onClose={close} title={open ? (open.status === 'approved' ? 'חשבונית ספק' : 'בדיקה ואישור של חשבונית') : ''}>
        {open && form && (
          <div className="space-y-3">
            <div className="space-y-1 text-sm">
              {(open.files || [{ id: 0, name: open.file_name }]).map((f) => (
                <div key={f.id} className="flex items-center gap-2 flex-wrap">
                  <span className="text-muted break-all">{f.name}</span>
                  <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={!f.id && !fileUrl} onClick={() => openFile(f.id)}>פתח</Button>
                  {!f.id && open.status === 'draft' && <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={busy} onClick={reread}>קרא שוב מהקובץ</Button>}
                </div>
              ))}
              {(open.files || []).length > 1 && <div className="text-muted text-xs">כמה קבצים של אותה חשבונית (למשל חשבונית וקבלה). לסאמיט נשלח הקובץ הראשון.</div>}
            </div>
            {(open.dup_ids || []).length > 0 && (
              <div className="text-sm rounded p-2 border border-off text-off">
                ייתכן שזו אותה הוצאה כמו חשבונית {open.dup_ids.map((d) => `#${d}`).join(', ')} (אותו ספק, ואותו מספר חשבונית או אותו סכום ותאריך). בדקו לפני אישור, כדי שההוצאה לא תיספר פעמיים.
              </div>
            )}
            {fileUrl && open.file_mime !== 'application/pdf' && (
              <img src={fileUrl} alt="החשבונית" className="w-full rounded border border-line" style={{ maxHeight: 260, objectFit: 'contain' }} />
            )}
            {open.ai_note && open.status === 'draft' && <div className="text-sm rounded border border-line p-2">{open.ai_note}</div>}
            {notice && <div className={`text-sm rounded p-2 border ${notice.ok ? 'border-line' : 'border-off text-off'}`}>{notice.text}</div>}
            {open.sumit_status === 'failed' && open.sumit_error && <div className="text-sm rounded p-2 border border-off text-off">סאמיט דחתה: {open.sumit_error}</div>}
            {locked && <div className="text-muted text-xs">ההוצאה {open.sumit_status === 'sent' ? 'כבר רשומה' : 'אולי רשומה'} בסאמיט — את פרטי החשבונית משנים שם. כאן אפשר לשנות הערה ומע״מ.</div>}

            <F label="שם הספק *"><Input value={form.supplier_name} onChange={set('supplier_name')} disabled={locked} /></F>
            <div className="flex gap-2 flex-wrap">
              <F label="ח.פ / עוסק מורשה"><Input dir="ltr" inputMode="numeric" value={form.supplier_tax_id} onChange={set('supplier_tax_id')} disabled={locked} /></F>
              <F label="מס׳ חשבונית"><Input dir="ltr" value={form.invoice_number} onChange={set('invoice_number')} disabled={locked} /></F>
            </div>
            <div className="flex gap-2 flex-wrap">
              <F label="תאריך החשבונית *"><Input dir="ltr" type="date" value={form.invoice_date} onChange={set('invoice_date')} disabled={locked} /></F>
              <F label="קטגוריה *">
                <Input list="supplier-inv-cats" value={form.category} onChange={set('category')} disabled={locked} />
                <datalist id="supplier-inv-cats">{(data?.categories || []).map((c) => <option key={c} value={c} />)}</datalist>
              </F>
            </div>
            <div className="flex gap-2 flex-wrap">
              <F label="סכום כולל מע״מ (₪) *"><Input dir="ltr" type="number" min="0" step="0.01" value={form.amount} onChange={set('amount')} disabled={locked} /></F>
              <F label="מתוכו מע״מ (₪)"><Input dir="ltr" type="number" min="0" step="0.01" value={form.vat} onChange={set('vat')} /></F>
            </div>
            <div className="flex gap-2 flex-wrap">
              <F label="תשלום">
                <Select className="w-full" value={form.paid_method} onChange={set('paid_method')} disabled={locked}>
                  <option value="">טרם שולם</option>
                  {Object.entries(methods).map(([v, he]) => <option key={v} value={v}>שולם — {he}</option>)}
                </Select>
              </F>
              {form.paid_method && <F label="תאריך התשלום"><Input dir="ltr" type="date" value={form.paid_on} onChange={set('paid_on')} disabled={locked} /></F>}
            </div>
            {(data?.recurring || []).length > 0 && (
              <F label="שייכת להוצאה קבועה">
                <Select className="w-full" value={form.recurring_id} onChange={set('recurring_id')}>
                  <option value="">לא — הוצאה בפני עצמה</option>
                  {data.recurring.map((x) => <option key={x.id} value={x.id}>{x.title} · ₪{Number(x.amount).toLocaleString('he-IL')} {x.recurrence === 'monthly' ? 'לחודש' : 'לשנה'}</option>)}
                </Select>
              </F>
            )}
            {form.recurring_id && <div className="text-muted text-xs">ההוצאה הקבועה כבר נספרת בדף «הכנסות והוצאות», ולכן החשבונית הזאת לא תוסיף שם שורה נוספת.</div>}
            <F label="הערה"><Input value={form.note} onChange={set('note')} /></F>
            {sumitOn && !form.paid_method && !locked && <div className="text-muted text-xs">סאמיט מקבלת הוצאה רק עם אופן התשלום. חשבונית שטרם שולמה תישמר בזימנא, ותישלח לסאמיט כשתסמנו ששולמה.</div>}

            <div className="flex gap-2 flex-wrap justify-between pt-1">
              <div className="flex gap-2 flex-wrap">
                {open.status === 'draft' && <Button disabled={busy || !canApprove} onClick={() => setConfirm('approve')}>אישור החשבונית</Button>}
                {open.status === 'approved' && sumitOn && open.sumit_status !== 'sent' && (
                  <Button disabled={busy || dirty || !open.paid_method} onClick={send} title={dirty ? 'שמרו את השינויים קודם' : ''}>{open.sumit_status === 'issuing' ? 'בדוק ושלח לסאמיט' : 'שלח לסאמיט'}</Button>
                )}
                <Button variant="ghost" disabled={busy || !dirty} onClick={save}>שמירה</Button>
              </div>
              <Button variant="danger" disabled={busy} onClick={() => setConfirm('delete')}>מחיקה</Button>
            </div>
            {open.status === 'draft' && !canApprove && <div className="text-muted text-xs">לאישור צריך: שם ספק, תאריך, סכום וקטגוריה.</div>}
          </div>
        )}
      </Modal>

      <Modal open={confirm === 'approve'} onClose={() => setConfirm(null)} title="לאשר את החשבונית?">
        {open && form && (
          <div className="space-y-3">
            <div className="text-sm">
              <b>{form.supplier_name}</b>{form.invoice_number ? ` · חשבונית ${form.invoice_number}` : ''} · {form.invoice_date} · <b dir="ltr">{fmtNis(form.amount)}</b> · {form.category}
            </div>
            {(open.dup_ids || []).length > 0 && <div className="text-sm rounded p-2 border border-off text-off">שימו לב: ייתכן שזו אותה הוצאה כמו חשבונית {open.dup_ids.map((d) => `#${d}`).join(', ')}. אם כן — אל תאשרו את שתיהן.</div>}
            <ul className="text-sm list-disc pr-5 space-y-1">
              <li>{form.recurring_id ? 'החשבונית תשויך להוצאה הקבועה (בלי שורה נוספת בדף «הכנסות והוצאות»).' : 'ההוצאה תיכנס לדף «הכנסות והוצאות».'}</li>
              {sumitOn && form.paid_method && <li>ההוצאה תירשם בסאמיט, עם הקובץ ({methods[form.paid_method]}). אחרי זה את הפרטים משנים בסאמיט.</li>}
              {sumitOn && !form.paid_method && <li>היא לא תישלח לסאמיט עכשיו, כי לא צוין איך שולמה.</li>}
              {!sumitOn && <li>השרת הזה אינו מחובר לסאמיט — ההוצאה תישמר בזימנא בלבד.</li>}
            </ul>
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" onClick={() => setConfirm(null)}>ביטול</Button>
              <Button disabled={busy} onClick={approve}>אישור</Button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={confirm === 'delete'} onClose={() => setConfirm(null)} title="למחוק את החשבונית?">
        {open && (
          <div className="space-y-3">
            <div className="text-sm">החשבונית תוסר מהרשימה ומדף «הכנסות והוצאות». אפשר לשחזר אותה מ«הצג מחוקים».</div>
            {open.sumit_status === 'sent' && <div className="text-sm text-off">שימו לב: ההוצאה כבר רשומה בסאמיט ותישאר שם. לביטול שלה — מבטלים אותה בסאמיט.</div>}
            <div className="flex gap-2 justify-end">
              <Button variant="ghost" onClick={() => setConfirm(null)}>ביטול</Button>
              <Button variant="danger" disabled={busy} onClick={doDelete}>מחיקה</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
