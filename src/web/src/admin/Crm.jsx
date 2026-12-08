import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { adminApi } from '../api.js';
import { Card, Button, Input, Select, Modal, ErrorNote, useAsync, SectionHead, FilterSelect, SearchSelect } from '../ui.jsx';
import { Plus, Minus, Phone, Trash2, UserRound, Link2, FileText, Copy, Check, Send, Mail, MessageCircle } from 'lucide-react';
import { IL_CITIES } from '../cities.js';

// CRM — ניהול לידים ומכירות: מי לא רוצה, מי מתעניין, מי הזמין, מה קנה, כמה
// שילם, מתי ואיך. סטטוסים רכים, ארכיון הפיך, כל כתיבה מבוקרת בשרת (audit).

const STATUS = {
  new: { label: 'חדש', cls: 'bg-[#E4EFFE] text-accent-dk' },
  interested: { label: 'מעוניין', cls: 'bg-[#FEF4D6] text-[#B45309]' },
  not_interested: { label: 'לא מעוניין', cls: 'bg-surface2 text-muted' },
  customer: { label: 'לקוח', cls: 'bg-[#E7F6EC] text-[#006e00]' },
};
const METHODS = {
  cash: 'מזומן', transfer: 'העברה בנקאית', bit: 'ביט', credit: 'אשראי', check: "צ'ק", other: 'אחר',
};
const ORDER_STATUS = { open: 'פתוחה', delivered: 'סופקה', cancelled: 'בוטלה' };
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : '');
const todayYmd = () => new Date().toISOString().slice(0, 10);
const plusDaysYmd = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);

const EMPTY_LEAD = { name: '', phones: [''], city: '', email: '', tax_id: '', source: '', devices: [], status: 'new', notes: '', follow_up: '', user_id: null, user_name: '' };
const CHANNELS = { 1: 'ערוץ אחד', 2: '2 ערוצים', 3: '3 ערוצים', 4: '4 ערוצים' };
const splitDevices = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
// Form rows are {c: channels, n: count}; storage stays a flat CSV ("4,4" = 2× ארבעה ערוצים).
const groupDevices = (csv) => {
  const by = {};
  for (const c of splitDevices(csv)) by[c] = (by[c] || 0) + 1;
  return Object.entries(by).map(([c, n]) => ({ c, n }));
};
const expandDevices = (rows) => rows
  .flatMap(({ c, n }) => Array(Math.max(1, Math.min(99, Number(n) || 1))).fill(c))
  .join(',');
// "2,4,4" → "‎1× 2 ערוצים · 2× 4 ערוצים"
const hwText = (l) => {
  const list = splitDevices(l.devices);
  if (!list.length) return null;
  const byType = {};
  for (const c of list) byType[c] = (byType[c] || 0) + 1;
  return Object.entries(byType).map(([c, n]) => `${n}× ${CHANNELS[c] || `${c} ערוצים`}`).join(' · ');
};
const splitPhones = (s) => {
  const arr = String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
  return arr.length ? arr : [''];
};

export function Crm() {
  const [data, setData] = useState(null); // { rows, counts, sources }
  const [fStatus, setFStatus] = useState('');
  const [fSource, setFSource] = useState('');
  const [fType, setFType] = useState(''); // device-type filter ('1'..'4')
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(false);
  const [leadForm, setLeadForm] = useState(null); // add/edit basic fields
  const [open, setOpen] = useState(null); // full lead (with orders+payments)
  const [orderForm, setOrderForm] = useState(null); // { description, amount, notes }
  const [payForm, setPayForm] = useState(null); // { orderId, amount, method, paid_on, note }
  const [archiving, setArchiving] = useState(null); // lead pending archive confirm
  const [contacts, setContacts] = useState([]); // system users for name-autocomplete
  const [catalog, setCatalog] = useState([]); // the 8 order items (1–4 channels × with/without installation)
  const [pickUser, setPickUser] = useState(null); // "order for an existing customer": { userId }
  const { busy, error, run, setError } = useAsync();
  useEffect(() => { adminApi.get('/crm/contacts').then(setContacts).catch(() => {}); }, []);
  useEffect(() => { adminApi.get('/crm/catalog').then(setCatalog).catch(() => {}); }, []);
  const [cardcom, setCardcom] = useState({ configured: false, mode: 'test' }); // is Cardcom usable + test/live
  const [payLink, setPayLink] = useState(null); // { url, copied } — the customer's pay link for an order
  useEffect(() => { adminApi.get('/crm/cardcom').then(setCardcom).catch(() => {}); }, []);
  const showPayLink = (orderId) => run(async () => {
    const r = await adminApi.post(`/crm/orders/${orderId}/pay-link`, {});
    setPayLink({ url: r.url, copied: false });
  });
  const copyPayLink = async () => {
    try { await navigator.clipboard.writeText(payLink.url); setPayLink({ ...payLink, copied: true }); } catch { /* the field is selectable */ }
  };
  // An invoice can be issued here for cash and bank transfer (a card pays through the pay link).
  const canInvoice = (m) => cardcom.configured && (m === 'cash' || m === 'transfer' || m === 'bit');
  // Send an existing document to the customer: { doc: { title, what, number, url, endpoint }, email, sent, copied }
  // — a payment's invoice, or an order's proforma (חשבון עסקה).
  const [sendInv, setSendInv] = useState(null);
  const invoiceDoc = (p) => ({ title: 'חשבונית', what: 'חשבונית מס-קבלה', number: p.doc_number, url: p.doc_url, endpoint: `/crm/payments/${p.id}/send-invoice` });
  const proformaDoc = (o) => ({ title: 'חשבון עסקה', what: 'חשבון עסקה', number: o.proforma_number, url: o.proforma_url, endpoint: `/crm/orders/${o.id}/send-proforma`, shared: `/crm/orders/${o.id}/proforma-shared` });
  const [proforma, setProforma] = useState(null); // order awaiting the 'issue a proforma' confirmation
  const [issueInv, setIssueInv] = useState(null); // payment pending 'issue invoice now' confirmation
  // wa.me wants an international number without + or leading zero.
  const waNumber = (phone) => { const d = String(phone || '').split(',')[0].replace(/\D/g, ''); return d.startsWith('0') ? `972${d.slice(1)}` : d; };
  // A proforma shared by WhatsApp or a copied link counts as sent (the customer's page shows it from then on).
  const noteShared = (via) => { if (sendInv?.doc.shared) adminApi.post(sendInv.doc.shared, { via }).catch(() => {}); };
  const docText = (d) => `שלום, ${d.what === 'חשבון עסקה' ? 'מצורף' : 'מצורפת'} ${d.what} מספר ${d.number} מזימנא: ${d.url}`;

  // Order form helpers: quantities per catalog key; the total is display-only — the
  // server prices the order from the keys.
  const qtyOf = (key) => Number(orderForm?.qty?.[key] || 0);
  const setQty = (key, n) => setOrderForm((f) => ({ ...f, qty: { ...f.qty, [key]: Math.max(0, Math.min(99, n)) } }));
  const orderLines = catalog.filter((i) => qtyOf(i.key) > 0).map((i) => ({ key: i.key, qty: qtyOf(i.key) }));
  const orderTotal = catalog.reduce((a, i) => a + i.price * qtyOf(i.key), 0);
  const newOrderForm = () => ({ qty: {}, notes: '' });
  const parseItems = (o) => { try { return o.items ? JSON.parse(o.items) : null; } catch { return null; } };
  // What the customer typed when ordering from their own panel (null on an office order).
  const orderBilling = (o) => { try { return o.billing ? JSON.parse(o.billing) : null; } catch { return null; } };

  // Existing customer → find or open their sales card, then straight to a new order.
  const startOrderForUser = () => run(async () => {
    const r = await adminApi.post('/crm/leads/for-user', { user_id: Number(pickUser.userId) });
    setPickUser(null);
    setOpen(await adminApi.get(`/crm/leads/${r.id}`));
    setOrderForm(newOrderForm());
    await refresh();
  });

  const refresh = async () => {
    const p = new URLSearchParams();
    if (fStatus) p.set('status', fStatus);
    if (fSource) p.set('source', fSource);
    if (search.trim()) p.set('q', search.trim());
    if (archived) p.set('archived', '1');
    setData(await adminApi.get(`/crm/leads${p.toString() ? `?${p}` : ''}`));
  };
  useEffect(() => {
    const t = setTimeout(() => { refresh().catch(setError); }, search ? 400 : 0);
    return () => clearTimeout(t);
  }, [fStatus, fSource, search, archived]); // eslint-disable-line react-hooks/exhaustive-deps

  const openLead = (id) => run(async () => setOpen(await adminApi.get(`/crm/leads/${id}`)));
  // Deep links into this page:
  //   ?open=<lead id>              (orders list row)        → that sales card
  //   ?open=<lead id>&order=new    (customer card)          → that sales card + the order form
  //   ?user=<user id>&order=new    (customer card, no sales card yet) → find/open the
  //                                 user's sales card, then the order form
  //   ?order=new                   (orders list "הזמנה חדשה") → pick the customer first
  const [sp, setSp] = useSearchParams();
  const deepLinkDone = useRef(false);
  useEffect(() => {
    const id = Number(sp.get('open'));
    const uid = Number(sp.get('user'));
    const wantOrder = sp.get('order') === 'new';
    if (!(Number.isInteger(id) && id > 0) && !wantOrder) return;
    if (deepLinkDone.current) return; // once — React re-runs mount effects in development
    deepLinkDone.current = true;
    // Consume only our own parameters; a filter that came along (?q=…) stays.
    const rest = new URLSearchParams(sp);
    ['open', 'user', 'order'].forEach((k) => rest.delete(k));
    setSp(rest, { replace: true });
    // run() shows the error itself (ErrorNote) and rethrows — nothing more to do with it here.
    if (wantOrder && Number.isInteger(uid) && uid > 0) {
      run(async () => {
        const r = await adminApi.post('/crm/leads/for-user', { user_id: uid });
        setOpen(await adminApi.get(`/crm/leads/${r.id}`));
        setOrderForm(newOrderForm());
        await refresh();
      }).catch(() => {});
    } else if (Number.isInteger(id) && id > 0) {
      run(async () => {
        setOpen(await adminApi.get(`/crm/leads/${id}`));
        if (wantOrder) setOrderForm(newOrderForm());
      }).catch(() => {});
    } else {
      setPickUser({ userId: '' });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const reopen = async () => { setOpen(await adminApi.get(`/crm/leads/${open.id}`)); await refresh(); };

  const saveLead = () => run(async () => {
    const b = {
      ...leadForm,
      phone: leadForm.phones.map((p) => p.trim()).filter(Boolean).join(', '),
      devices: expandDevices(leadForm.devices),
    };
    delete b.id;
    delete b.phones;
    delete b.user_name;
    if (leadForm.id) await adminApi.patch(`/crm/leads/${leadForm.id}`, b);
    else await adminApi.post('/crm/leads', b);
    // Saving closes EVERYTHING (edit form + the lead card) — back to the list.
    setLeadForm(null);
    setOpen(null);
    await refresh();
  });

  // Autocomplete: match system users by name or any of their phones.
  const nameMatches = (q) => {
    const s = q.trim();
    if (s.length < 2) return [];
    return contacts.filter((c) => c.full_name.includes(s) || c.phones.includes(s)).slice(0, 6);
  };
  const pickContact = (c) => setLeadForm({
    ...leadForm, name: c.full_name, user_id: c.id, user_name: c.full_name,
    phones: c.phones ? splitPhones(c.phones) : leadForm.phones,
  });

  const setLeadStatus = (lead, status) => run(async () => {
    await adminApi.patch(`/crm/leads/${lead.id}`, { status });
    await refresh();
    if (open && open.id === lead.id) await reopen();
  });

  const counts = data?.counts || {};
  const filtering = fStatus || fSource || search || archived || fType;
  const debt = (row) => Number(row.total_amount) - Number(row.total_paid);

  // Device demand across the current view + the type filter itself.
  const shownRows = (data?.rows || []).filter((l) => !fType || splitDevices(l.devices).includes(fType));
  const devTotals = {};
  let devTotal = 0;
  for (const l of (data?.rows || [])) {
    for (const c of splitDevices(l.devices)) { devTotals[c] = (devTotals[c] || 0) + 1; devTotal += 1; }
  }

  return (
    <div className="space-y-4">
      <SectionHead title="מכירות ולידים" />

      {/* מונים: חדש/מעוניין/לקוח (לחיצים) + סה"כ מכשירים מבוקשים. לא-מעוניין
          נשאר זמין בסינון הסטטוסים. */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Object.entries(STATUS).filter(([k]) => k !== 'not_interested').map(([k, s]) => (
          <Card key={k} className={`cursor-pointer text-center ${fStatus === k ? 'border-accent' : ''}`}
            onClick={() => setFStatus(fStatus === k ? '' : k)} role="button">
            <div className="text-2xl font-bold">{counts[k] || 0}</div>
            <div className={`inline-block text-xs font-medium rounded-full px-2 py-0.5 mt-1 ${s.cls}`}>{s.label}</div>
          </Card>
        ))}
        <Card className="text-center">
          <div className="text-2xl font-bold">{devTotal}</div>
          <div className="inline-block text-xs font-medium rounded-full px-2 py-0.5 mt-1 bg-[#E4EFFE] text-accent-dk">מכשירים מבוקשים</div>
        </Card>
      </div>

      {/* פילוח לפי סוג; לחיצה על סוג מסננת את הרשימה */}
      <Card className="flex items-center gap-2 flex-wrap py-3">
        <b className="text-sm">לפי סוג:</b>
        {Object.entries(CHANNELS).map(([v, n]) => (
          <button key={v} disabled={!devTotals[v] && fType !== v}
            className={`text-xs font-medium rounded-full px-2.5 py-1 cursor-pointer transition-colors
              ${fType === v ? 'bg-accent text-white' : devTotals[v] ? 'bg-[#E4EFFE] text-accent-dk hover:bg-accent/20' : 'bg-surface2 text-muted cursor-default'}`}
            onClick={() => setFType(fType === v ? '' : v)}>
            {n}: {devTotals[v] || 0}
          </button>
        ))}
        {fType && <span className="text-xs text-muted">מציג לידים עם {CHANNELS[fType]}</span>}
      </Card>

      {/* סינון */}
      <div className="flex gap-2 flex-wrap items-center">
        <FilterSelect className="py-2 text-sm w-36" value={fStatus} onChange={(e) => setFStatus(e.target.value)}>
          <option value="">כל הסטטוסים</option>
          {Object.entries(STATUS).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
        </FilterSelect>
        <FilterSelect className="py-2 text-sm w-36" value={fSource} onChange={(e) => setFSource(e.target.value)}>
          <option value="">כל המקורות</option>
          {(data?.sources || []).map((s) => <option key={s} value={s}>{s}</option>)}
        </FilterSelect>
        <Input className="w-56 py-2 text-sm" placeholder="חיפוש: שם, טלפון, עיר, הערות…"
          value={search} onChange={(e) => setSearch(e.target.value)} />
        <label className="flex items-center gap-1 text-sm text-muted">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> ארכיון
        </label>
        {filtering && (
          <Button variant="ghost" className="text-sm" onClick={() => { setFStatus(''); setFSource(''); setSearch(''); setArchived(false); setFType(''); }}>נקה סינון</Button>
        )}
      </div>
      <ErrorNote error={error} />

      {/* הוספה — תמיד צמוד מעל הרשימה */}
      <div className="flex justify-end gap-2 flex-wrap">
        <Button variant="ghost" onClick={() => { setError(null); setPickUser({ userId: '' }); }}>
          <span className="inline-flex items-center gap-1"><UserRound size={16} />הזמנה ללקוח קיים</span>
        </Button>
        <Button onClick={() => setLeadForm({ ...EMPTY_LEAD, follow_up: plusDaysYmd(14) })}>
          <span className="inline-flex items-center gap-1"><Plus size={16} />ליד חדש</span>
        </Button>
      </div>

      {/* רשימה */}
      <Card flush>
        {data == null ? (
          <p className="text-muted p-8 text-center">טוען…</p>
        ) : shownRows.length === 0 ? (
          <p className="text-muted p-8 text-center">אין לידים{filtering ? ' בסינון הנוכחי' : ' עדיין — הוסיפו את הראשון'}</p>
        ) : (
          shownRows.map((l) => (
            <div key={l.id} onClick={() => (archived ? null : openLead(l.id))}
              className={`flex items-center gap-3 px-4 py-3 border-b border-line last:border-b-0 flex-wrap ${archived ? '' : 'cursor-pointer hover:bg-surface2/50'}`}>
              <span className={`text-xs font-medium rounded-full px-2 py-0.5 shrink-0 ${STATUS[l.status]?.cls || ''}`}>{STATUS[l.status]?.label || l.status}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2 flex-wrap">
                  <b>{l.name}</b>
                  {l.phone && <span className="text-sm text-muted inline-flex items-center gap-1" dir="ltr"><Phone size={12} />{l.phone}</span>}
                  {l.city && <span className="text-sm text-muted">{l.city}</span>}
                  {l.source && <span className="text-xs text-muted">מקור: {l.source}</span>}
                  {hwText(l) && <span className="text-xs font-medium text-accent-dk bg-[#E4EFFE] rounded-full px-2 py-0.5">{hwText(l)}</span>}
                </div>
                {l.notes && <div className="text-sm text-muted truncate">{l.notes}</div>}
              </div>
              {l.follow_up && <span className="text-xs text-muted shrink-0">מעקב: {fmtD(l.follow_up)}</span>}
              {Number(l.total_amount) > 0 && (
                <span className="text-sm shrink-0">
                  <b style={{ color: '#006e00' }}>{ils(l.total_paid)}</b>
                  <span className="text-muted"> / {ils(l.total_amount)}</span>
                  {debt(l) > 0 && <b style={{ color: '#e11d48' }}> · חוב {ils(debt(l))}</b>}
                </span>
              )}
              {archived && (
                <Button variant="ghost" className="!px-2 !py-1 text-xs" disabled={busy}
                  onClick={() => run(async () => { await adminApi.patch(`/crm/leads/${l.id}`, { deleted: false }); await refresh(); })}>שחזר</Button>
              )}
            </div>
          ))
        )}
      </Card>

      {/* ליד מלא: פרטים, סטטוס, הזמנות ותשלומים */}
      <Modal open={!!open} onClose={() => setOpen(null)} title={open ? open.name : ''}>
        {open && (
          <div className="space-y-4">
            <div className="text-sm text-muted flex flex-wrap gap-x-4 gap-y-1">
              {open.phone && <span dir="ltr">{open.phone}</span>}
              {open.email && <span dir="ltr">{open.email}</span>}
              {open.city && <span>{open.city}</span>}
              {open.source && <span>מקור: {open.source}</span>}
              {hwText(open) && <span className="font-medium text-accent-dk">{hwText(open)}</span>}
              {open.follow_up && <span>מעקב: {fmtD(open.follow_up)}</span>}
              {open.user_name && <span>משתמש במערכת: {open.user_name}</span>}
            </div>
            {open.notes && <div className="border border-line rounded-[10px] px-3 py-2 text-sm whitespace-pre-wrap">{open.notes}</div>}

            <div className="flex gap-1.5 flex-wrap">
              {Object.entries(STATUS).map(([k, s]) => (
                <Button key={k} variant={open.status === k ? 'primary' : 'ghost'} className="!px-2.5 !py-1 text-xs"
                  disabled={busy} onClick={() => setLeadStatus(open, k)}>{s.label}</Button>
              ))}
            </div>

            {/* הזמנות */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <b className="text-sm">הזמנות</b>
                <Button variant="ghost" className="!px-2 !py-1 text-xs"
                  onClick={() => { setError(null); setOrderForm(newOrderForm()); }}>
                  <span className="inline-flex items-center gap-1"><Plus size={13} />הזמנה</span>
                </Button>
              </div>
              {open.orders.length === 0 && <p className="text-muted text-sm">אין הזמנות עדיין.</p>}
              {open.orders.map((o) => {
                const paid = o.payments.reduce((a, p) => a + Number(p.amount), 0);
                // Rounded to agorot — float dust must not read as "something is still due".
                const left = Math.round((Number(o.amount) - paid) * 100) / 100;
                // The proforma on file still asks for exactly what is owed now?
                const proformaNow = Boolean(o.proforma_number) && left > 0 && Math.abs(Number(o.proforma_amount) - left) < 0.005;
                return (
                  <div key={o.id} className={`border border-line rounded-[10px] p-3 space-y-2 ${o.status === 'cancelled' ? 'opacity-50' : ''}`}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <b className="text-sm flex-1">{o.description}
                        {o.pay_pref && <span className="ms-2 text-[11px] font-medium rounded-full px-2 py-px bg-[#FEF4D6] text-[#92400E] whitespace-nowrap align-middle">{o.pay_pref === 'rep' ? 'הזמנת לקוח · תשלום מול נציג' : 'הזמנת לקוח · כרטיס אשראי'}</span>}
                      </b>
                      <span className="text-sm">{ils(o.amount)}</span>
                      <Select className="!py-0.5 text-xs" value={o.status} disabled={busy}
                        onChange={(e) => run(async () => { await adminApi.patch(`/crm/orders/${o.id}`, { status: e.target.value }); await reopen(); })}>
                        {Object.entries(ORDER_STATUS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
                      </Select>
                    </div>
                    {orderBilling(o) && (
                      <div className="text-[13px] bg-surface2 rounded-[8px] px-2.5 py-1.5 space-y-0.5">
                        <div><span className="text-muted">לחשבונית: </span>{orderBilling(o).name}{orderBilling(o).tax_id ? ` · ת.ז./ח.פ. ${orderBilling(o).tax_id}` : ''}</div>
                        <div><span className="text-muted">קשר: </span><span dir="ltr">{orderBilling(o).phone}</span> · <span dir="ltr">{orderBilling(o).email}</span></div>
                        <div><span className="text-muted">כתובת: </span>{orderBilling(o).street} {orderBilling(o).house}{orderBilling(o).apt ? `, דירה ${orderBilling(o).apt}` : ''}, {orderBilling(o).city}</div>
                        {orderBilling(o).notes && <div className="break-words"><span className="text-muted">הערות הלקוח: </span>{orderBilling(o).notes}</div>}
                      </div>
                    )}
                    {parseItems(o) && (
                      <ul className="text-[13px] text-muted space-y-0.5">
                        {parseItems(o).map((it) => (
                          <li key={it.key} className="flex justify-between gap-2">
                            <span>{it.qty}× {it.label}</span><span dir="ltr">{ils(it.total)}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {o.payments.map((p) => (
                      <div key={p.id} className="flex items-center gap-2 text-sm">
                        <span style={{ color: '#006e00' }} className="font-medium">{ils(p.amount)}</span>
                        <span className="text-muted">{METHODS[p.method] || p.method} · {fmtD(p.paid_on)}{p.note ? ` · ${p.note}` : ''}</span>
                        {p.doc_url && (
                          <a href={p.doc_url} target="_blank" rel="noreferrer" title="פתיחת החשבונית (PDF)"
                            className="inline-flex items-center gap-1 text-xs font-semibold rounded-full bg-accent text-white px-2.5 py-1 hover:bg-accent-dk">
                            <FileText size={12} />הצג חשבונית {p.doc_number}
                          </a>
                        )}
                        {p.doc_url && (
                          <button type="button" title="שליחת החשבונית ללקוח" onClick={() => { setError(null); setSendInv({ doc: invoiceDoc(p), email: orderBilling(o)?.email || open.email || '', phone: orderBilling(o)?.phone || open.phone, sent: null, copied: false }); }}
                            className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2 cursor-pointer">
                            <Send size={12} />שלח
                          </button>
                        )}
                        {!p.doc_url && !p.doc_type && canInvoice(p.method) && (
                          <button type="button" onClick={() => { setError(null); setIssueInv(p); }}
                            className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2 cursor-pointer">
                            <FileText size={12} />הפק חשבונית
                          </button>
                        )}
                        {/* הפקה שלא הושלמה (קארדקום לא ענה): ייתכן שהחשבונית קיימת */}
                        {!p.doc_url && !p.doc_number && p.doc_type === 'issuing' && canInvoice(p.method) && (
                          <button type="button" title="הפקה קודמת לא הושלמה" onClick={() => { setError(null); setIssueInv({ ...p, retry: true }); }}
                            className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-[#92400E] text-[#92400E] px-2.5 py-1 hover:bg-[#FEF4D6] cursor-pointer">
                            <FileText size={12} />חשבונית לא הושלמה
                          </button>
                        )}
                        <button disabled={busy} title="מחק תשלום" className="text-muted hover:text-off cursor-pointer ms-auto"
                          onClick={() => run(async () => { await adminApi.del(`/crm/payments/${p.id}`); await reopen(); })}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                    {o.proforma_number && o.status !== 'cancelled' && left > 0 && (
                      <div className="flex items-center gap-2 flex-wrap text-sm">
                        {o.proforma_url ? (
                          <a href={o.proforma_url} target="_blank" rel="noreferrer" title="פתיחת חשבון העסקה (PDF)"
                            className={`inline-flex items-center gap-1 text-xs font-semibold rounded-full border px-2.5 py-1 hover:bg-surface2 ${proformaNow ? 'border-accent text-accent' : 'border-line text-muted'}`}>
                            <FileText size={12} />חשבון עסקה {o.proforma_number}
                          </a>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-line text-muted px-2.5 py-1" title="קארדקום לא החזיר קישור — המסמך נמצא בקארדקום">
                            <FileText size={12} />חשבון עסקה {o.proforma_number} (ללא קישור)
                          </span>
                        )}
                        <span className="text-muted text-xs">{ils(o.proforma_amount)} · {fmtD(o.proforma_at)}</span>
                        {proformaNow && o.proforma_url && (
                          <button type="button" title="שליחת חשבון העסקה ללקוח" onClick={() => { setError(null); setSendInv({ doc: proformaDoc(o), email: orderBilling(o)?.email || open.email || '', phone: orderBilling(o)?.phone || open.phone, sent: null, copied: false }); }}
                            className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2 cursor-pointer">
                            <Send size={12} />שלח
                          </button>
                        )}
                        {!proformaNow && (
                          <span className="text-[11px] font-medium rounded-full px-2 py-px bg-[#FEF4D6] text-[#92400E]" title="היתרה לתשלום השתנתה מאז ההפקה">לא עדכני — הפיקו חדש</span>
                        )}
                      </div>
                    )}
                    <div className="flex items-center gap-2 text-sm flex-wrap">
                      {left > 0 && o.status !== 'cancelled'
                        ? <b style={{ color: '#e11d48' }}>נותר לתשלום: {ils(left)}</b>
                        : o.status !== 'cancelled' && <b style={{ color: '#006e00' }}>שולם במלואו ✓</b>}
                      {o.status !== 'cancelled' && left > 0 && cardcom.configured && (
                        <Button variant="ghost" className="!px-2 !py-0.5 text-xs ms-auto" disabled={busy} onClick={() => { setError(null); setProforma({ ...o, left }); }}>
                          <span className="inline-flex items-center gap-1"><FileText size={12} />חשבון עסקה</span>
                        </Button>
                      )}
                      {o.status !== 'cancelled' && left > 0 && cardcom.configured && (
                        <Button variant="ghost" className="!px-2 !py-0.5 text-xs" disabled={busy} onClick={() => showPayLink(o.id)}>
                          <span className="inline-flex items-center gap-1"><Link2 size={12} />קישור לתשלום בכרטיס</span>
                        </Button>
                      )}
                      {o.status !== 'cancelled' && (
                        <Button variant="ghost" className={`!px-2 !py-0.5 text-xs ${left > 0 && cardcom.configured ? '' : 'ms-auto'}`}
                          onClick={() => { setError(null); setPayForm({ orderId: o.id, amount: left > 0 ? String(left) : '', method: '', paid_on: todayYmd(), note: '', reference: '', invoice: cardcom.configured }); }}>
                          <span className="inline-flex items-center gap-1"><Plus size={12} />תשלום</span>
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            <Link to={`/admin/contact?lead=${open.id}`} className="text-accent-dk text-sm hover:underline inline-flex items-center gap-1">
              <Phone size={13} />כרטיס לקוח מלא — כל השיחות, הוואטסאפ והפניות →
            </Link>

            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setLeadForm({
                id: open.id, name: open.name, phones: splitPhones(open.phone), city: open.city || '', email: open.email || '',
                tax_id: open.tax_id || '', source: open.source || '', devices: groupDevices(open.devices),
                status: open.status, notes: open.notes || '',
                follow_up: open.follow_up ? String(open.follow_up).slice(0, 10) : '',
                user_id: open.user_id || null, user_name: open.user_name || '',
              })}>עריכת פרטים</Button>
              <Button variant="danger" onClick={() => setArchiving(open)}>העבר לארכיון</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* טופס ליד */}
      <Modal open={!!leadForm} onClose={() => setLeadForm(null)} title={leadForm?.id ? 'עריכת ליד' : 'ליד חדש'}>
        {leadForm && (
          <div className="space-y-2">
            <div className="relative">
              <Input placeholder="שם *" value={leadForm.name}
                onChange={(e) => setLeadForm({ ...leadForm, name: e.target.value, user_id: null, user_name: '' })} />
              {/* autocomplete from system users — picking links user_id + fills phones */}
              {!leadForm.user_id && nameMatches(leadForm.name).length > 0 && (
                <div className="absolute z-10 inset-x-0 top-full mt-1 bg-surface border border-line rounded-[10px] shadow-lg overflow-hidden">
                  {nameMatches(leadForm.name).map((c) => (
                    <button key={c.id} className="w-full text-right px-3 py-2 text-sm hover:bg-surface2 cursor-pointer flex justify-between gap-2"
                      onClick={() => pickContact(c)}>
                      <span>{c.full_name}</span>
                      <span className="text-muted text-xs" dir="ltr">{c.phones.split(',')[0] || ''}</span>
                    </button>
                  ))}
                </div>
              )}
              {leadForm.user_id && (
                <div className="text-xs mt-1 flex items-center gap-1.5" style={{ color: '#006e00' }}>
                  ✓ מקושר למשתמש {leadForm.user_name}
                  <button className="text-muted underline cursor-pointer" onClick={() => setLeadForm({ ...leadForm, user_id: null, user_name: '' })}>נתק</button>
                </div>
              )}
            </div>
            {leadForm.phones.map((p, i) => (
              <div key={i} className="flex gap-2 items-center">
                <Input placeholder={i === 0 ? 'טלפון' : 'טלפון נוסף'} dir="ltr" value={p}
                  onChange={(e) => setLeadForm({ ...leadForm, phones: leadForm.phones.map((x, j) => (j === i ? e.target.value : x)) })} />
                {leadForm.phones.length > 1 && (
                  <button className="text-muted hover:text-off cursor-pointer shrink-0" title="הסר מספר"
                    onClick={() => setLeadForm({ ...leadForm, phones: leadForm.phones.filter((_, j) => j !== i) })}>
                    <Trash2 size={15} />
                  </button>
                )}
              </div>
            ))}
            <button className="text-accent-dk text-sm cursor-pointer inline-flex items-center gap-1 hover:underline"
              onClick={() => setLeadForm({ ...leadForm, phones: [...leadForm.phones, ''] })}>
              <Plus size={14} />מספר טלפון נוסף
            </button>
            <div className="grid grid-cols-2 gap-2">
              {/* the datalist attaches only once typing starts — otherwise the browser
                  pops the full city list on mere focus */}
              <Input placeholder="עיר" value={leadForm.city} list={leadForm.city ? 'il-cities' : undefined}
                onChange={(e) => setLeadForm({ ...leadForm, city: e.target.value })} />
              <datalist id="il-cities">{IL_CITIES.map((c) => <option key={c} value={c} />)}</datalist>
              <Input placeholder="מקור (המלצה, טלפון…)" value={leadForm.source} list="crm-sources"
                onChange={(e) => setLeadForm({ ...leadForm, source: e.target.value })} />
              <datalist id="crm-sources">{(data?.sources || []).map((s) => <option key={s} value={s} />)}</datalist>
            </div>
            <Input placeholder="אימייל" dir="ltr" value={leadForm.email} onChange={(e) => setLeadForm({ ...leadForm, email: e.target.value })} />
            <Input placeholder="ח.פ / עוסק מורשה (ללקוח עסקי — יודפס בחשבונית)" dir="ltr" inputMode="numeric" value={leadForm.tax_id || ''}
              onChange={(e) => setLeadForm({ ...leadForm, tax_id: e.target.value.replace(/[^\d-]/g, '').slice(0, 12) })} />
            <div className="flex gap-1.5 flex-wrap items-center">
              <span className="text-xs text-muted">סטטוס:</span>
              {Object.entries(STATUS).map(([k, s]) => (
                <Button key={k} variant={leadForm.status === k ? 'primary' : 'ghost'} className="!px-2.5 !py-1 text-xs"
                  onClick={() => setLeadForm({ ...leadForm, status: k })}>{s.label}</Button>
              ))}
            </div>
            {leadForm.devices.length > 0 && <span className="text-xs text-muted">מכשירים</span>}
            {leadForm.devices.map((row, i) => (
              <div key={i} className="flex gap-2 items-center">
                <Input type="number" min="1" max="99" dir="ltr" className="!w-16 text-center" value={row.n}
                  onChange={(e) => setLeadForm({ ...leadForm, devices: leadForm.devices.map((x, j) => (j === i ? { ...x, n: e.target.value } : x)) })} />
                <span className="text-muted shrink-0">×</span>
                <Select className="flex-1" value={row.c}
                  onChange={(e) => setLeadForm({ ...leadForm, devices: leadForm.devices.map((x, j) => (j === i ? { ...x, c: e.target.value } : x)) })}>
                  {Object.entries(CHANNELS).map(([v, n]) => <option key={v} value={v}>{n}</option>)}
                </Select>
                <button className="text-muted hover:text-off cursor-pointer shrink-0" title="הסר מכשיר"
                  onClick={() => setLeadForm({ ...leadForm, devices: leadForm.devices.filter((_, j) => j !== i) })}>
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
            <button className="text-accent-dk text-sm cursor-pointer inline-flex items-center gap-1 hover:underline"
              onClick={() => setLeadForm({ ...leadForm, devices: [...leadForm.devices, { c: '2', n: 1 }] })}>
              <Plus size={14} />הוסף מכשיר
            </button>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted shrink-0">תאריך מעקב:</span>
              <Input type="date" value={leadForm.follow_up} onChange={(e) => setLeadForm({ ...leadForm, follow_up: e.target.value })} />
            </div>
            <textarea className="w-full border border-line rounded-[10px] px-3 py-2 min-h-[70px] bg-surface focus:outline-accent"
              placeholder="הערות…" value={leadForm.notes} onChange={(e) => setLeadForm({ ...leadForm, notes: e.target.value })} />
            <ErrorNote error={error} />
            <Button className="w-full" disabled={busy || leadForm.name.trim().length < 2} onClick={saveLead}>שמירה</Button>
          </div>
        )}
      </Modal>

      {/* טופס הזמנה */}
      <Modal open={!!orderForm} onClose={() => setOrderForm(null)} title="הזמנה חדשה">
        {orderForm && (
          <div className="space-y-3">
            {open && <p className="text-sm text-muted">עבור <b className="text-ink">{open.name}</b> · המחירים כוללים מע״מ</p>}
            {/* 4 channel sizes × without / with installation; a quantity stepper per item */}
            <div className="border border-line rounded-[10px] overflow-hidden">
              <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 px-3 py-2 text-xs font-semibold bg-surface2 border-b border-line">
                <span>פריט</span><span className="w-[104px] text-center">ללא התקנה</span><span className="w-[104px] text-center">עם התקנה</span>
              </div>
              {[1, 2, 3, 4].map((c) => {
                const pair = [catalog.find((i) => i.channels === c && !i.install), catalog.find((i) => i.channels === c && i.install)];
                return (
                  <div key={c} className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 items-center px-3 py-2 border-b border-line last:border-b-0">
                    <span className="text-sm font-medium">{CHANNELS[c]}</span>
                    {pair.map((it, k) => (it ? (
                      <div key={it.key} className="w-[104px] flex flex-col items-center gap-1">
                        <span className="text-xs text-muted" dir="ltr">{ils(it.price)}</span>
                        <div className="flex items-center gap-1.5">
                          <button type="button" aria-label="הפחת" disabled={!qtyOf(it.key)} onClick={() => setQty(it.key, qtyOf(it.key) - 1)}
                            className="w-7 h-7 grid place-items-center rounded-full border border-line cursor-pointer disabled:opacity-30 hover:bg-surface2"><Minus size={13} /></button>
                          <b className={`w-5 text-center text-sm ${qtyOf(it.key) ? 'text-accent' : 'text-muted'}`}>{qtyOf(it.key)}</b>
                          <button type="button" aria-label="הוסף" onClick={() => setQty(it.key, qtyOf(it.key) + 1)}
                            className="w-7 h-7 grid place-items-center rounded-full border border-line cursor-pointer hover:bg-surface2"><Plus size={13} /></button>
                        </div>
                      </div>
                    ) : <span key={k} className="w-[104px]" />))}
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted">{orderLines.length ? `${orderLines.reduce((a, l) => a + l.qty, 0)} פריטים` : 'בחרו פריטים'}</span>
              <b className="text-base">סה״כ כולל מע״מ: <span dir="ltr">{ils(orderTotal)}</span></b>
            </div>
            <Input placeholder="הערות (אופציונלי)" value={orderForm.notes}
              onChange={(e) => setOrderForm({ ...orderForm, notes: e.target.value })} />
            <ErrorNote error={error} />
            <Button className="w-full" disabled={busy || !orderLines.length}
              onClick={() => run(async () => {
                await adminApi.post(`/crm/leads/${open.id}/orders`, { items: orderLines, notes: orderForm.notes });
                setOrderForm(null);
                await reopen();
              })}>שמירת הזמנה</Button>
          </div>
        )}
      </Modal>

      {/* הזמנה ללקוח קיים — בוחרים משתמש מהמערכת, נפתח כרטיס המכירות שלו וטופס ההזמנה */}
      <Modal open={!!pickUser} onClose={() => setPickUser(null)} title="הזמנה ללקוח קיים">
        {pickUser && (
          <div className="space-y-3">
            <p className="text-sm text-muted">בחרו לקוח מרשימת המשתמשים במערכת. אם עוד אין לו כרטיס מכירות — ייפתח אחד אוטומטית. למי שעדיין אינו לקוח במערכת: פתחו לו ליד בעמוד הזה, ובכרטיס שלו לחצו ״הזמנה״.</p>
            <SearchSelect className="w-full" value={pickUser.userId} onChange={(v) => setPickUser({ userId: v })}
              allLabel="בחרו לקוח…" placeholder="חיפוש לפי שם או טלפון…"
              options={contacts.map((c) => ({ value: String(c.id), label: c.full_name, hint: c.phones.split(',')[0] || '', search: c.phones }))} />
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy || !pickUser.userId} onClick={startOrderForUser}>המשך להזמנה</Button>
              <Button variant="ghost" onClick={() => setPickUser(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* שליחת מסמך קיים ללקוח — חשבונית או חשבון עסקה */}
      <Modal open={!!sendInv} onClose={() => setSendInv(null)} title={sendInv ? `שליחת ${sendInv.doc.title} ${sendInv.doc.number}` : ''}>
        {sendInv && (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <span className="text-sm font-medium flex items-center gap-1.5"><Mail size={14} />באימייל</span>
              <div className="flex gap-2">
                <Input type="email" dir="ltr" placeholder="כתובת האימייל של הלקוח" value={sendInv.email}
                  onChange={(e) => setSendInv({ ...sendInv, email: e.target.value, sent: null })} />
                <Button disabled={busy || !sendInv.email.trim()} onClick={() => run(async () => {
                  const r = await adminApi.post(sendInv.doc.endpoint, { email: sendInv.email.trim() });
                  setSendInv((s) => (s ? { ...s, sent: r.to } : s));
                })}>שלח</Button>
              </div>
              {sendInv.sent && <p className="text-xs" style={{ color: '#006e00' }}>נשלח אל <span dir="ltr">{sendInv.sent}</span> ✓</p>}
            </div>
            <div className="flex gap-2 flex-wrap">
              {waNumber(sendInv.phone || open?.phone) && (
                <a href={`https://wa.me/${waNumber(sendInv.phone || open.phone)}?text=${encodeURIComponent(docText(sendInv.doc))}`} target="_blank" rel="noreferrer"
                  onClick={() => noteShared('whatsapp')}
                  className="inline-flex items-center gap-1.5 text-sm rounded-[10px] border border-line px-3 py-2 hover:bg-surface2">
                  <MessageCircle size={15} />פתח בוואטסאפ
                </a>
              )}
              <button type="button" className="inline-flex items-center gap-1.5 text-sm rounded-[10px] border border-line px-3 py-2 hover:bg-surface2 cursor-pointer"
                onClick={async () => { try { await navigator.clipboard.writeText(sendInv.doc.url); setSendInv({ ...sendInv, copied: true }); noteShared('link'); } catch { /* ignore */ } }}>
                {sendInv.copied ? <Check size={15} /> : <Copy size={15} />}{sendInv.copied ? 'הקישור הועתק' : 'העתק קישור'}
              </button>
            </div>
            <p className="text-xs text-muted">וואטסאפ נפתח עם הודעה מוכנה למספר של הלקוח — השליחה עצמה בלחיצה שלכם.{sendInv.doc.shared ? ' אחרי שליחה בכל אחת מהדרכים, חשבון העסקה מופיע גם ללקוח בעמוד ההזמנות שלו באתר.' : ''}</p>
            <ErrorNote error={error} />
          </div>
        )}
      </Modal>

      {/* הפקת חשבון עסקה להזמנה — לפני תשלום */}
      <Modal open={!!proforma} onClose={() => setProforma(null)} title="להפיק חשבון עסקה?">
        {proforma && (
          <div className="space-y-3">
            <p className="text-sm">יופק בקארדקום חשבון עסקה על היתרה לתשלום, <b>{ils(proforma.left)}</b>, עבור ״{proforma.description}״.</p>
            <p className="text-sm text-muted">חשבון עסקה הוא בקשה לתשלום ואינו חשבונית מס — חשבונית מס-קבלה מופקת כרגיל כשהתשלום נרשם. המסמך לא נשלח ללקוח מעצמו, והלקוח לא רואה אותו באתר עד שתשלחו: אחרי ההפקה שולחים אותו מכאן בלחיצה על ״שלח״.</p>
            {proforma.proforma_number && (
              <p className="text-sm rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">להזמנה כבר הופק חשבון עסקה {proforma.proforma_number}. הפקה נוספת תציג כאן את החדש; הקודם נשאר בקארדקום.</p>
            )}
            {cardcom.mode !== 'live' && <p className="text-xs text-muted">מסוף בדיקות — המסמך יופק בסביבת הבדיקות של קארדקום.</p>}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                const r = await adminApi.post(`/crm/orders/${proforma.id}/proforma`);
                await reopen();
                if (r.stale) throw new Error('חשבון העסקה הופק, אבל היתרה לתשלום השתנתה בזמן ההפקה (נרשם תשלום?) — הוא כבר אינו עדכני. סגרו ובדקו את ההזמנה.');
                setProforma(null);
              })}>{busy ? 'מפיק…' : 'כן, הפק'}</Button>
              <Button variant="ghost" onClick={() => setProforma(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* הפקת חשבונית לתשלום שנרשם בלי חשבונית */}
      <Modal open={!!issueInv} onClose={() => setIssueInv(null)} title="להפיק חשבונית?">
        {issueInv && (
          <div className="space-y-3">
            <p className="text-sm">תופק חשבונית מס-קבלה בקארדקום על <b>{ils(issueInv.amount)}</b> ({METHODS[issueInv.method]}, {fmtD(issueInv.paid_on)}){open?.email ? <> ותישלח ל-<span dir="ltr">{open.email}</span></> : ''}.</p>
            <p className={`text-xs rounded-[10px] px-3 py-2 ${cardcom.mode === 'test' ? 'bg-[#FEF4D6] text-[#92400E]' : 'bg-off-bg text-off'}`}>
              {cardcom.mode === 'test' ? 'סביבת בדיקות — מסמך בדיקה, לא חשבונית אמיתית.' : 'מסמך חשבונאי אמיתי. אי אפשר למחוק אותו — ביטול רק בחשבונית זיכוי.'}
            </p>
            {issueInv.retry && (
              <p className="text-xs rounded-[10px] px-3 py-2 bg-[#FEF4D6] text-[#92400E]">
                הפקה קודמת לתשלום הזה לא הושלמה, וייתכן שהחשבונית כבר קיימת בקארדקום. בדקו שם לפני שממשיכים — הפקה חוזרת תיצור חשבונית נוספת.
              </p>
            )}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                await adminApi.post(`/crm/payments/${issueInv.id}/invoice`, issueInv.retry ? { retry: true } : {});
                setIssueInv(null);
                await reopen();
              })}>כן, הפק חשבונית</Button>
              <Button variant="ghost" onClick={() => setIssueInv(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* קישור התשלום של הלקוח */}
      <Modal open={!!payLink} onClose={() => setPayLink(null)} title="קישור לתשלום בכרטיס">
        {payLink && (
          <div className="space-y-3">
            <p className="text-sm text-muted">שלחו את הקישור ללקוח. הוא רואה את ההזמנה ואת היתרה, ומשלם בדף מאובטח של קארדקום; החשבונית מופקת אוטומטית והתשלום נרשם כאן.</p>
            {cardcom.mode === 'test' && <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">סביבת בדיקות — לא יבוצע חיוב אמיתי.</p>}
            <div className="flex gap-2">
              <Input readOnly dir="ltr" className="text-xs" value={payLink.url} onFocus={(e) => e.target.select()} />
              <Button onClick={copyPayLink}><span className="inline-flex items-center gap-1">{payLink.copied ? <Check size={15} /> : <Copy size={15} />}{payLink.copied ? 'הועתק' : 'העתק'}</span></Button>
            </div>
            <a href={payLink.url} target="_blank" rel="noreferrer" className="text-accent-dk text-sm hover:underline">פתיחת דף התשלום ←</a>
          </div>
        )}
      </Modal>

      {/* טופס תשלום */}
      <Modal open={!!payForm} onClose={() => setPayForm(null)} title="רישום תשלום">
        {payForm && (
          <div className="space-y-2">
            <Input placeholder="סכום בש״ח" dir="ltr" inputMode="decimal" value={payForm.amount}
              onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
            <Select className="w-full" value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value })}>
              <option value="" disabled>אמצעי תשלום…</option>
              {Object.entries(METHODS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
            </Select>
            {payForm.method === 'transfer' && (
              <Input placeholder="אסמכתא של ההעברה (אופציונלי)" dir="ltr" value={payForm.reference}
                onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })} />
            )}
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted shrink-0">מתי שולם:</span>
              <Input type="date" value={payForm.paid_on} onChange={(e) => setPayForm({ ...payForm, paid_on: e.target.value })} />
            </div>
            <Input placeholder="הערה (אופציונלי)" value={payForm.note} onChange={(e) => setPayForm({ ...payForm, note: e.target.value })} />
            {canInvoice(payForm.method) && (
              <label className="flex items-start gap-2 text-sm cursor-pointer border border-line rounded-[10px] px-3 py-2">
                <input type="checkbox" className="mt-1" checked={payForm.invoice} onChange={(e) => setPayForm({ ...payForm, invoice: e.target.checked })} />
                <span>
                  הפק חשבונית מס-קבלה בקארדקום{open?.email ? <> ושלח ל-<span dir="ltr">{open.email}</span></> : ''}
                  <span className="block text-xs text-muted">{cardcom.mode === 'test' ? 'סביבת בדיקות — מסמך בדיקה, לא חשבונית אמיתית.' : 'מסמך חשבונאי אמיתי — ביטול רק בחשבונית זיכוי.'}</span>
                </span>
              </label>
            )}
            {payForm.method === 'credit' && cardcom.configured && (
              <p className="text-xs text-muted">לחיוב בכרטיס עם חשבונית אוטומטית השתמשו ב״קישור לתשלום בכרטיס״. כאן נרשם תשלום שכבר התקבל, ללא חשבונית.</p>
            )}
            <ErrorNote error={error} />
            <Button className="w-full" disabled={busy || !(Number(payForm.amount) > 0) || !payForm.method}
              onClick={() => run(async () => {
                await adminApi.post(`/crm/orders/${payForm.orderId}/payments`, {
                  amount: Number(payForm.amount), method: payForm.method, paid_on: payForm.paid_on, note: payForm.note,
                  reference: payForm.method === 'transfer' ? payForm.reference : undefined,
                  issue_document: canInvoice(payForm.method) && payForm.invoice,
                });
                setPayForm(null);
                await reopen();
              })}>{canInvoice(payForm.method) && payForm.invoice ? 'שמירה והפקת חשבונית' : 'שמירה'}</Button>
          </div>
        )}
      </Modal>

      {/* אישור ארכיון — רך והפיך */}
      <Modal open={!!archiving} onClose={() => setArchiving(null)} title="להעביר לארכיון?">
        {archiving && (
          <div className="space-y-3">
            <p className="text-sm"><b>{archiving.name}</b> יוסתר מהרשימה (כולל ההזמנות והתשלומים שלו). אפשר לשחזר בכל רגע מתצוגת הארכיון.</p>
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                await adminApi.patch(`/crm/leads/${archiving.id}`, { deleted: true });
                setArchiving(null);
                setOpen(null);
                await refresh();
              })}>כן, לארכיון</Button>
              <Button variant="ghost" onClick={() => setArchiving(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
