import { useEffect, useState } from 'react';
import { adminApi, adminRole } from '../api.js';
import { Button, Input, Select, Modal, ErrorNote, useAsync } from '../ui.jsx';
import { Plus, Minus, Trash2, Link2, FileText, Copy, Check, Send, Mail, MessageCircle, Pencil, Ban } from 'lucide-react';

// The orders of one sales card (ליד) — everything that can be done with an order,
// in one place for every page that shows them (the sales card in מכירות ולידים, the
// orders tab of כרטיס לקוח): the list, a new order from the catalog, editing an
// order, recording a payment, issuing / showing / sending the tax invoice-receipt,
// the proforma (חשבון עסקה) and the card pay link — and, before there is an order,
// the price quotes (הצעות מחיר): write, edit, send, turn into an order, cancel / restore.
//
// A hook, not a component: the shared Modal renders in place (no portal), so the
// page puts `section` where the list belongs and `modals` at its own top level —
// never a dialog inside another dialog.
//
//   const orders = useLeadOrders({ lead, userId, onChanged, onLeadCreated });
//   …{orders.section}…   {orders.modals}   orders.openNew()
//
// lead          the sales card with its orders + payments (GET /crm/leads/:id), or null.
//               Its `orders` may also hold orders of the person's OTHER sales cards
//               (the customer card merges them) — every action works by order id.
// userId        a registered customer: a new order always goes on the sales card LINKED
//               to the account (found or opened), so it shows in their own orders page
// only          show just this order (the orders page opens one order at a time)
// onChanged     reload `lead` after any change
// onLeadCreated a sales card was opened for the user (id) — reload, the lead changed

const METHODS = {
  cash: 'מזומן', transfer: 'העברה בנקאית', bit: 'ביט', credit: 'אשראי', check: "צ'ק", other: 'אחר',
};
const ORDER_STATUS = { open: 'פתוחה', delivered: 'סופקה', cancelled: 'בוטלה' };
// A quote's state chip: [label, classes]. 'open' reads "נשלחה" once the office sent it.
const QUOTE_STATE = {
  open: ['טרם נשלחה', 'bg-surface2 text-muted'], sent: ['נשלחה ללקוח', 'bg-[#E4EFFE] text-accent-dk'],
  approved: ['אושרה', 'bg-[#E7F6EC] text-[#006e00]'], expired: ['פג תוקף', 'bg-[#FEF4D6] text-[#92400E]'], cancelled: ['בוטלה', 'bg-surface2 text-muted'],
};
const fmtYmd = (s) => (s ? String(s).slice(0, 10).split('-').reverse().join('.') : '');
const CHANNELS = { 1: 'ערוץ אחד', 2: '2 ערוצים', 3: '3 ערוצים', 4: '4 ערוצים' };
const ils = (n) => `₪${Number(n || 0).toLocaleString('he-IL')}`;
const fmtD = (d) => (d ? new Date(d).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' }) : '');
const todayYmd = () => new Date().toISOString().slice(0, 10);
// Today in Israel — what the server measures a quote's validity date against.
const todayIL = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());

export function useLeadOrders({ lead, userId = null, only = null, onChanged, onLeadCreated }) {
  const [orderForm, setOrderForm] = useState(null); // { kind: 'order' | 'quote', qty, notes, leadId, valid_until } — a new order / price quote from the catalog
  const [payForm, setPayForm] = useState(null); // { orderId, amount, method, paid_on, note }
  const [editOrder, setEditOrder] = useState(null); // { id, description, amount, notes, proforma, paid }
  const [delPay, setDelPay] = useState(null); // payment awaiting the delete confirmation
  const [catalog, setCatalog] = useState([]); // the 8 order items (1–4 channels × with/without installation)
  const { busy, error, run, setError } = useAsync();
  useEffect(() => { adminApi.get('/crm/catalog').then(setCatalog).catch(() => {}); }, []);
  const [cardcom, setCardcom] = useState({ configured: false, card: false, mode: 'test' }); // is Cardcom usable + test/live; card = may a card payment be offered here
  const [payLink, setPayLink] = useState(null); // { url, copied } — the customer's pay link for an order
  // Known only once the server answered: until then nothing may be called "a test environment".
  const [modesKnown, setModesKnown] = useState(false);
  useEffect(() => { adminApi.get('/crm/cardcom').then((r) => { setCardcom(r); setModesKnown(true); }).catch(() => {}); }, []);
  const showPayLink = (orderId) => run(async () => {
    const r = await adminApi.post(`/crm/orders/${orderId}/pay-link`, {});
    setPayLink({ url: r.url, copied: false });
  });
  const copyPayLink = async () => {
    try { await navigator.clipboard.writeText(payLink.url); setPayLink({ ...payLink, copied: true }); } catch { /* the field is selectable */ }
  };
  // An invoice can be issued here for cash and bank transfer (a card pays through the pay link).
  // Documents (invoice, proforma) are issued by Cardcom or by the accounting software
  // (Sumit) — the server says which, whether it is usable, and for which payment methods.
  const docs = cardcom.docs || { provider: 'cardcom', name: 'קארדקום', configured: cardcom.configured, mode: cardcom.mode, methods: ['cash', 'transfer', 'bit'] };
  const canInvoice = (m) => docs.configured && docs.methods.includes(m);
  // Send an existing document to the customer: { doc: { title, what, number, url, endpoint }, email, sent, copied }
  // — a payment's invoice, or an order's proforma (חשבון עסקה).
  const [sendInv, setSendInv] = useState(null);
  const invoiceDoc = (p) => ({ title: 'חשבונית', what: 'חשבונית מס-קבלה', number: p.doc_number, url: p.doc_url, endpoint: `/crm/payments/${p.id}/send-invoice` });
  const proformaDoc = (o) => ({ title: 'חשבון עסקה', what: 'חשבון עסקה', number: o.proforma_number, url: o.proforma_url, endpoint: `/crm/orders/${o.id}/send-proforma`, shared: `/crm/orders/${o.id}/proforma-shared`, sharedNote: 'חשבון העסקה מופיע' });
  const [proforma, setProforma] = useState(null); // order awaiting the 'issue a proforma' confirmation
  // הצעות מחיר: Zimna's own document (no Cardcom / accounting software) — the customer
  // reads and approves it on its public page; approving writes a normal order.
  const quoteLink = (q) => `${window.location.origin}/quote/${q.token}`;
  const quoteDoc = (q) => ({ title: 'הצעת מחיר', what: 'הצעת מחיר', number: q.id, url: quoteLink(q), endpoint: `/crm/quotes/${q.id}/send`, shared: `/crm/quotes/${q.id}/shared`, sharedNote: 'הצעת המחיר מופיעה' });
  const [editQuote, setEditQuote] = useState(null); // { id, description, amount, notes, valid_until, sent }
  const [quoteAct, setQuoteAct] = useState(null); // { type: 'approve' | 'cancel', q } awaiting confirmation
  const [issueInv, setIssueInv] = useState(null); // payment pending 'issue invoice now' confirmation
  const [testOrder, setTestOrder] = useState(null); // { leadId } — the superadmin's ₪1 test order awaiting confirmation
  const isSuper = adminRole() === 'superadmin';
  const [cancelInv, setCancelInv] = useState(null); // { p, reason } — an invoice awaiting the 'cancel it' confirmation
  // wa.me wants an international number without + or leading zero.
  const waNumber = (phone) => { const d = String(phone || '').split(',')[0].replace(/\D/g, ''); return d.startsWith('0') ? `972${d.slice(1)}` : d; };
  // A proforma shared by WhatsApp or a copied link counts as sent (the customer's page shows it from then on).
  const noteShared = (via) => { if (sendInv?.doc.shared) adminApi.post(sendInv.doc.shared, { via }).then(() => sendInv.doc.title === 'הצעת מחיר' && onChanged?.()).catch(() => {}); };
  const docText = (d) => `שלום, ${d.what === 'חשבון עסקה' ? 'מצורף' : 'מצורפת'} ${d.what} מספר ${d.number} מזימנא: ${d.url}`;

  // Order form helpers: quantities per catalog key; the total is display-only — the
  // server prices the order from the keys.
  const qtyOf = (key) => Number(orderForm?.qty?.[key] || 0);
  const setQty = (key, n) => setOrderForm((f) => ({ ...f, qty: { ...f.qty, [key]: Math.max(0, Math.min(99, n)) } }));
  const orderLines = catalog.filter((i) => qtyOf(i.key) > 0).map((i) => ({ key: i.key, qty: qtyOf(i.key) }));
  const orderTotal = catalog.reduce((a, i) => a + i.price * qtyOf(i.key), 0);
  const parseItems = (o) => { try { return o.items ? JSON.parse(o.items) : null; } catch { return null; } };
  // What the customer typed when ordering from their own panel (null on an office order).
  const orderBilling = (o) => { try { return o.billing ? JSON.parse(o.billing) : null; } catch { return null; } };

  const changed = async () => { await onChanged?.(); };
  // Who an order's documents go to: the order's own invoice details, else the sales
  // card the ORDER belongs to — which is not always `lead`: the customer card merges
  // the orders of several cards and stamps each with its owner (lead_email / lead_phone).
  // Mirrors the server's default (services/orderBilling.js invoiceParty).
  const partyOf = (o) => {
    const b = o ? orderBilling(o) : null;
    const own = o && Object.hasOwn(o, 'lead_email') ? { email: o.lead_email, phone: o.lead_phone } : { email: lead?.email, phone: lead?.phone };
    return { email: b?.email || own.email || '', phone: b?.phone || own.phone || '' };
  };
  const orderById = (id) => (lead?.orders || []).find((x) => x.id === id) || null;
  const list = (lead?.orders || []).filter((o) => !only || o.id === only);
  const quotes = only ? [] : (lead?.quotes || []);
  const anyDialog = Boolean(orderForm || payForm || editOrder || delPay || sendInv || proforma || issueInv || payLink || editQuote || quoteAct || testOrder);
  // A dialog that closed takes its error with it — it must not resurface on the list.
  useEffect(() => { if (!anyDialog) setError(null); }, [anyDialog]); // eslint-disable-line react-hooks/exhaustive-deps
  // An error of an action done straight on the list (status, delete, pay link) shows on
  // the list; one raised inside a dialog shows in that dialog.
  const sectionError = anyDialog ? null : error;
  const canAdd = Boolean(lead?.id || userId);
  // The order form. A registered customer's order goes on the sales card linked to
  // their account — found, or opened now — even when the card on screen is another one.
  const openNew = (leadId = null, kind = 'order') => run(async () => {
    setError(null);
    let target = leadId || (userId && Number(lead?.user_id) !== Number(userId) ? null : lead?.id) || null;
    if (!target) {
      if (!userId) throw new Error('ללקוח הזה אין כרטיס מכירות — פתחו לו ליד בעמוד מכירות ולידים');
      const r = await adminApi.post('/crm/leads/for-user', { user_id: Number(userId) });
      target = r.id;
      if (Number(lead?.id) !== Number(r.id)) await onLeadCreated?.(r.id);
    }
    if (kind === 'test') setTestOrder({ leadId: target });
    else setOrderForm({ kind, qty: {}, notes: '', leadId: target, valid_until: '' });
  }).catch(() => {});
  const openNewQuote = (leadId = null) => openNew(leadId, 'quote');

  const section = (
    <>
    {/* הצעות מחיר — לפני שיש הזמנה */}
    {!only && (
    <div className="space-y-2 mb-4">
      <div className="flex items-center justify-between">
        <b className="text-sm">הצעות מחיר</b>
        <Button variant="ghost" className="!px-2 !py-1 text-xs"
          disabled={busy || !canAdd} onClick={() => openNewQuote()}>
          <span className="inline-flex items-center gap-1"><Plus size={13} />הצעת מחיר</span>
        </Button>
      </div>
      {quotes.length === 0 && <p className="text-muted text-sm">אין הצעות מחיר.</p>}
      {quotes.map((q) => {
        const chip = QUOTE_STATE[q.state === 'open' && q.sent_at ? 'sent' : q.state] || QUOTE_STATE.open;
        const party = Object.hasOwn(q, 'lead_email') ? { email: q.lead_email || '', phone: q.lead_phone || '' } : { email: lead?.email || '', phone: lead?.phone || '' };
        return (
          <div key={q.id} className={`border border-line rounded-[10px] p-3 space-y-2 ${q.state === 'cancelled' ? 'opacity-50' : ''}`}>
            <div className="flex items-center gap-2 flex-wrap">
              <b className="text-sm flex-1 min-w-0 break-words">{q.description}</b>
              <span className="text-sm" dir="ltr">{ils(q.amount)}</span>
              <span className={`text-[11px] font-medium rounded-full px-2 py-px whitespace-nowrap ${chip[1]}`}>{chip[0]}</span>
              {q.state !== 'approved' && (
                <button type="button" title="עריכת הצעת המחיר" className="text-muted hover:text-ink cursor-pointer p-1"
                  onClick={() => { setError(null); setEditQuote({ id: q.id, description: q.description || '', amount: String(Number(q.amount)), notes: q.notes || '', valid_until: q.valid_until || '', sent: Boolean(q.sent_at) }); }}>
                  <Pencil size={14} />
                </button>
              )}
            </div>
            <div className="text-xs text-muted">
              הצעת מחיר {q.id} · {fmtD(q.created_at)}{q.valid_until ? ` · בתוקף עד ${fmtYmd(q.valid_until)}` : ''}{q.state === 'approved' && q.order_id ? ` · הפכה להזמנה ${q.order_id}` : ''}{q.notes ? ` · ${q.notes}` : ''}
            </div>
            <div className="flex items-center gap-2 text-sm flex-wrap">
              <a href={`${quoteLink(q)}?preview=1`} target="_blank" rel="noreferrer" title="פתיחת הצעת המחיר כפי שהלקוח רואה אותה"
                className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2">
                <FileText size={12} />הצג
              </a>
              {q.state === 'open' && (
                <button type="button" title="שליחת הצעת המחיר ללקוח" onClick={() => { setError(null); setSendInv({ doc: quoteDoc(q), ...party, sent: null, copied: false }); }}
                  className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2 cursor-pointer">
                  <Send size={12} />שלח
                </button>
              )}
              {q.state === 'cancelled' && (
                <Button variant="ghost" className="!px-2 !py-0.5 text-xs ms-auto" disabled={busy}
                  onClick={() => run(async () => { await adminApi.patch(`/crm/quotes/${q.id}`, { status: 'open' }); await changed(); })}>שחזר</Button>
              )}
              {(q.state === 'open' || q.state === 'expired') && (
                <Button variant="ghost" className="!px-2 !py-0.5 text-xs ms-auto" disabled={busy} onClick={() => { setError(null); setQuoteAct({ type: 'cancel', q }); }}>ביטול ההצעה</Button>
              )}
              {q.state === 'open' && (
                <Button variant="ghost" className="!px-2 !py-0.5 text-xs" disabled={busy} onClick={() => { setError(null); setQuoteAct({ type: 'approve', q }); }}>
                  <span className="inline-flex items-center gap-1"><Check size={12} />הפוך להזמנה</span>
                </Button>
              )}
              {/* an approval that broke off before its order was written: the office completes it */}
              {q.state === 'approved' && !q.order_id && (
                <>
                  <span className="text-[11px] font-medium rounded-full px-2 py-px bg-[#FEF4D6] text-[#92400E]">אושרה, אך ההזמנה לא נפתחה</span>
                  <Button variant="ghost" className="!px-2 !py-0.5 text-xs ms-auto" disabled={busy} onClick={() => { setError(null); setQuoteAct({ type: 'approve', q }); }}>
                    <span className="inline-flex items-center gap-1"><Check size={12} />פתח הזמנה</span>
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
    )}

    {/* הזמנות */}
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <b className="text-sm">{only ? 'הזמנה' : 'הזמנות'}</b>
        {/* one order on its own (the orders page): a new order is opened from the page itself */}
        {!only && (
        <div className="flex items-center gap-1">
          {/* מנהל-על בלבד: הזמנת בדיקה אמיתית של שקל אחד */}
          {isSuper && (
          <Button variant="ghost" className="!px-2 !py-1 text-xs" title="הזמנה אמיתית של ₪1 לבדיקת תשלום וחשבונית — למנהל-על בלבד"
            disabled={busy || !canAdd} onClick={() => openNew(null, 'test')}>
            <span className="inline-flex items-center gap-1"><Plus size={13} />בדיקה ₪1</span>
          </Button>
          )}
          <Button variant="ghost" className="!px-2 !py-1 text-xs"
            disabled={busy || !canAdd} onClick={() => openNew()}>
            <span className="inline-flex items-center gap-1"><Plus size={13} />הזמנה</span>
          </Button>
        </div>
        )}
      </div>
      <ErrorNote error={sectionError} />
      {list.length === 0 && <p className="text-muted text-sm">אין הזמנות עדיין.</p>}
      {list.map((o) => {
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
                onChange={(e) => run(async () => { await adminApi.patch(`/crm/orders/${o.id}`, { status: e.target.value }); await changed(); })}>
                {Object.entries(ORDER_STATUS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}
              </Select>
              <button type="button" title="עריכת ההזמנה" className="text-muted hover:text-ink cursor-pointer p-1"
                onClick={() => { setError(null); setEditOrder({ id: o.id, description: o.description || '', amount: String(Number(o.amount)), notes: o.notes || '', proforma: o.proforma_number, paid }); }}>
                <Pencil size={14} />
              </button>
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
                  <button type="button" title="שליחת החשבונית ללקוח" onClick={() => { setError(null); setSendInv({ doc: invoiceDoc(p), ...partyOf(o), sent: null, copied: false }); }}
                    className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-accent text-accent px-2.5 py-1 hover:bg-surface2 cursor-pointer">
                    <Send size={12} />שלח
                  </button>
                )}
                {/* ביטול חשבונית (חשבונית זיכוי) — רק לחשבונית שסאמיט הפיקה */}
                {p.doc_number && p.doc_provider === 'sumit' && (
                  <button type="button" title={p.credit_state === 'issuing' ? 'ביטול קודם לא הושלם' : 'ביטול החשבונית בחשבונית זיכוי'} onClick={() => { setError(null); setCancelInv({ p, reason: '', refund: null }); }}
                    className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-[#92400E] text-[#92400E] px-2.5 py-1 hover:bg-[#FEF4D6] cursor-pointer">
                    <Ban size={12} />{p.credit_state === 'issuing' ? 'ביטול לא הושלם' : 'בטל חשבונית'}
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
                  onClick={() => { setError(null); setDelPay(p); }}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            {(o.credited || []).map((p) => (
              <div key={`c${p.id}`} className="flex items-center gap-2 flex-wrap text-sm text-muted">
                <span className="line-through">{ils(p.amount)}</span>
                <span>חשבונית {p.doc_number} בוטלה · {fmtD(p.credit_at)}{p.refund_state === 'done' ? ' · הכסף הוחזר לכרטיס' : ''}{p.credit_reason ? ` · ${p.credit_reason}` : ''}</span>
                {p.credit_doc_url && (
                  <a href={p.credit_doc_url} target="_blank" rel="noreferrer" title="פתיחת חשבונית הזיכוי (PDF)"
                    className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-line px-2.5 py-1 hover:bg-surface2">
                    <FileText size={12} />חשבונית זיכוי {p.credit_doc_number}
                  </a>
                )}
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
                  <span className="inline-flex items-center gap-1 text-xs font-semibold rounded-full border border-line text-muted px-2.5 py-1" title={`${docs.name} לא החזירה קישור — המסמך נמצא ב${docs.name}`}>
                    <FileText size={12} />חשבון עסקה {o.proforma_number} (ללא קישור)
                  </span>
                )}
                <span className="text-muted text-xs">{ils(o.proforma_amount)} · {fmtD(o.proforma_at)}</span>
                {proformaNow && o.proforma_url && (
                  <button type="button" title="שליחת חשבון העסקה ללקוח" onClick={() => { setError(null); setSendInv({ doc: proformaDoc(o), ...partyOf(o), sent: null, copied: false }); }}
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
              {o.status !== 'cancelled' && left > 0 && docs.configured && (
                <Button variant="ghost" className="!px-2 !py-0.5 text-xs ms-auto" disabled={busy} onClick={() => { setError(null); setProforma({ ...o, left }); }}>
                  <span className="inline-flex items-center gap-1"><FileText size={12} />חשבון עסקה</span>
                </Button>
              )}
              {/* כשהתשלום בכרטיס כבוי בשרת: רק מנהל-על, ורק בהזמנת הבדיקה של ₪1 */}
              {o.status !== 'cancelled' && left > 0 && (cardcom.card || (cardcom.configured && isSuper && o.description === 'בדיקת מערכת — הזמנת ניסיון' && Number(o.amount) === 1)) && (
                <Button variant="ghost" className={`!px-2 !py-0.5 text-xs ${docs.configured ? '' : 'ms-auto'}`} disabled={busy} onClick={() => showPayLink(o.id)}>
                  <span className="inline-flex items-center gap-1"><Link2 size={12} />קישור לתשלום בכרטיס</span>
                </Button>
              )}
              {o.status !== 'cancelled' && (
                <Button variant="ghost" className={`!px-2 !py-0.5 text-xs ${left > 0 && (cardcom.card || docs.configured) ? '' : 'ms-auto'}`}
                  onClick={() => { setError(null); setPayForm({ orderId: o.id, amount: left > 0 ? String(left) : '', method: '', paid_on: todayYmd(), note: '', reference: '', invoice: docs.configured }); }}>
                  <span className="inline-flex items-center gap-1"><Plus size={12} />תשלום</span>
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>

    </>
  );

  const modals = (
    <>
      {/* טופס הזמנה */}
      <Modal open={!!orderForm} onClose={() => setOrderForm(null)} title={orderForm?.kind === 'quote' ? 'הצעת מחיר חדשה' : 'הזמנה חדשה'}>
        {orderForm && (
          <div className="space-y-3">
            {lead && <p className="text-sm text-muted">עבור <b className="text-ink">{lead?.name}</b> · המחירים כוללים מע״מ</p>}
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
            {orderForm.kind === 'quote' && (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-sm text-muted shrink-0">בתוקף עד (אופציונלי):</span>
                  <Input type="date" min={todayIL()} value={orderForm.valid_until} onChange={(e) => setOrderForm({ ...orderForm, valid_until: e.target.value })} />
                </div>
                <p className="text-xs text-muted">ההצעה נשמרת כאן ואינה נשלחת מעצמה — אחרי השמירה שולחים אותה ללקוח בלחיצה על ״שלח״. מחיר מיוחד (הנחה) קובעים בעריכת ההצעה אחרי השמירה.</p>
              </>
            )}
            <ErrorNote error={error} />
            <Button className="w-full" disabled={busy || !orderLines.length}
              onClick={() => run(async () => {
                if (orderForm.kind === 'quote') await adminApi.post(`/crm/leads/${orderForm.leadId}/quotes`, { items: orderLines, notes: orderForm.notes, valid_until: orderForm.valid_until || null });
                else await adminApi.post(`/crm/leads/${orderForm.leadId}/orders`, { items: orderLines, notes: orderForm.notes });
                setOrderForm(null);
                await changed();
              })}>{orderForm.kind === 'quote' ? 'שמירת הצעת מחיר' : 'שמירת הזמנה'}</Button>
          </div>
        )}
      </Modal>


      {/* מחיקת תשלום — רק אחרי אישור */}
      <Modal open={!!delPay} onClose={() => setDelPay(null)} title="למחוק את התשלום?">
        {delPay && (
          <div className="space-y-3">
            <p className="text-sm">התשלום על סך <b>{ils(delPay.amount)}</b> ({METHODS[delPay.method] || delPay.method}, {fmtD(delPay.paid_on)}) יוסר מההזמנה, והיתרה לתשלום תגדל בהתאם.</p>
            {delPay.doc_number && (
              <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">לתשלום הזה הופקה חשבונית {delPay.doc_number}. המחיקה כאן אינה מבטלת אותה ב{docs.name} — ביטול חשבונית נעשה רק בחשבונית זיכוי.</p>
            )}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                await adminApi.del(`/crm/payments/${delPay.id}`);
                setDelPay(null);
                await changed();
              })}>כן, מחק תשלום</Button>
              <Button variant="ghost" onClick={() => setDelPay(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* עריכת הזמנה — תיאור, סכום, הערות */}
      <Modal open={!!editOrder} onClose={() => setEditOrder(null)} title="עריכת הזמנה">
        {editOrder && (
          <div className="space-y-2">
            <label className="block text-sm"><span className="text-muted">מה הוזמן</span>
              <Input value={editOrder.description} onChange={(e) => setEditOrder({ ...editOrder, description: e.target.value })} />
            </label>
            <label className="block text-sm"><span className="text-muted">סכום כולל מע״מ (₪)</span>
              <Input dir="ltr" inputMode="decimal" value={editOrder.amount} onChange={(e) => setEditOrder({ ...editOrder, amount: e.target.value })} />
            </label>
            <label className="block text-sm"><span className="text-muted">הערות</span>
              <Input value={editOrder.notes} onChange={(e) => setEditOrder({ ...editOrder, notes: e.target.value })} />
            </label>
            {Number(editOrder.amount) < editOrder.paid && (
              <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">הסכום נמוך ממה שכבר שולם ({ils(editOrder.paid)}).</p>
            )}
            {editOrder.proforma && (
              <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">להזמנה הופק חשבון עסקה {editOrder.proforma}. שינוי בתיאור או בסכום יסיר אותו מההזמנה (הוא נשאר ב{docs.name}) — אפשר להפיק חדש אחרי השמירה.</p>
            )}
            <p className="text-xs text-muted">חשבונית שכבר הופקה לא משתנה. שינוי בתיאור או בסכום מסיר מההזמנה את פירוט הפריטים מהקטלוג — ההזמנה והחשבונית הבאה יציגו את התיאור והסכום החדשים.</p>
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy || editOrder.description.trim().length < 2 || !String(editOrder.amount).trim() || !(Number(editOrder.amount) > 0)}
                onClick={() => run(async () => {
                  const o = list.find((x) => x.id === editOrder.id) || {};
                  const b = {};
                  if (editOrder.description.trim() !== String(o.description || '')) b.description = editOrder.description.trim();
                  if (Number(editOrder.amount) !== Number(o.amount)) b.amount = Number(editOrder.amount);
                  if ((editOrder.notes || '') !== (o.notes || '')) b.notes = editOrder.notes;
                  if (Object.keys(b).length) { await adminApi.patch(`/crm/orders/${editOrder.id}`, b); await changed(); }
                  setEditOrder(null);
                })}>שמירה</Button>
              <Button variant="ghost" onClick={() => setEditOrder(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* עריכת הצעת מחיר — תיאור, מחיר, הערות, תוקף */}
      <Modal open={!!editQuote} onClose={() => setEditQuote(null)} title={editQuote ? `עריכת הצעת מחיר ${editQuote.id}` : ''}>
        {editQuote && (
          <div className="space-y-2">
            <label className="block text-sm"><span className="text-muted">מה מוצע (מופיע בהצעה מתחת לכותרת)</span>
              <Input value={editQuote.description} onChange={(e) => setEditQuote({ ...editQuote, description: e.target.value })} />
            </label>
            <label className="block text-sm"><span className="text-muted">מחיר כולל מע״מ (₪)</span>
              <Input dir="ltr" inputMode="decimal" value={editQuote.amount} onChange={(e) => setEditQuote({ ...editQuote, amount: e.target.value })} />
            </label>
            <label className="block text-sm"><span className="text-muted">הערות (מופיעות בהצעה)</span>
              <Input value={editQuote.notes} onChange={(e) => setEditQuote({ ...editQuote, notes: e.target.value })} />
            </label>
            <label className="block text-sm"><span className="text-muted">בתוקף עד (ריק = ללא הגבלה)</span>
              <Input type="date" min={todayIL()} value={editQuote.valid_until} onChange={(e) => setEditQuote({ ...editQuote, valid_until: e.target.value })} />
            </label>
            <p className="text-xs text-muted">מחיר נמוך ממחיר המחירון של הפריטים מוצג ללקוח כהנחה. מחיר גבוה ממנו מוצג עם התיאור בלבד, בלי פירוט הפריטים.</p>
            {editQuote.sent && <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">ההצעה כבר נשלחה ללקוח. הקישור שבידיו יציג מעכשיו את הנוסח המעודכן.</p>}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy || editQuote.description.trim().length < 2 || !(Number(editQuote.amount) > 0)}
                onClick={() => run(async () => {
                  const q = quotes.find((x) => x.id === editQuote.id) || {};
                  const b = {};
                  if (editQuote.description.trim() !== String(q.description || '')) b.description = editQuote.description.trim();
                  if (Number(editQuote.amount) !== Number(q.amount)) b.amount = Number(editQuote.amount);
                  if ((editQuote.notes || '') !== (q.notes || '')) b.notes = editQuote.notes;
                  if ((editQuote.valid_until || '') !== (q.valid_until || '')) b.valid_until = editQuote.valid_until || null;
                  if (Object.keys(b).length) { await adminApi.patch(`/crm/quotes/${editQuote.id}`, b); await changed(); }
                  setEditQuote(null);
                })}>שמירה</Button>
              <Button variant="ghost" onClick={() => setEditQuote(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* הצעת מחיר: הפיכה להזמנה / ביטול — רק אחרי אישור */}
      <Modal open={!!quoteAct} onClose={() => setQuoteAct(null)} title={quoteAct?.type === 'approve' ? 'להפוך את ההצעה להזמנה?' : 'לבטל את הצעת המחיר?'}>
        {quoteAct && (
          <div className="space-y-3">
            {quoteAct.type === 'approve' ? (
              <p className="text-sm">תיפתח הזמנה על סך <b>{ils(quoteAct.q.amount)}</b> עבור ״{quoteAct.q.description}״, לפי הצעת מחיר {quoteAct.q.id}. ההצעה תסומן כמאושרת, וההמשך — תשלום, חשבונית — נעשה מההזמנה.</p>
            ) : (
              <p className="text-sm">הצעת מחיר {quoteAct.q.id} (״{quoteAct.q.description}״, {ils(quoteAct.q.amount)}) תסומן כמבוטלת: הלקוח לא יוכל לאשר אותה, והיא תרד מעמוד ההזמנות שלו. אפשר לשחזר אותה מכאן בכל עת.</p>
            )}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                if (quoteAct.type === 'approve') await adminApi.post(`/crm/quotes/${quoteAct.q.id}/approve`, { version: quoteAct.q.version });
                else await adminApi.patch(`/crm/quotes/${quoteAct.q.id}`, { status: 'cancelled' });
                setQuoteAct(null);
                await changed();
              })}>{quoteAct.type === 'approve' ? 'כן, פתח הזמנה' : 'כן, בטל הצעה'}</Button>
              <Button variant="ghost" onClick={() => setQuoteAct(null)}>חזרה</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* שליחת מסמך קיים ללקוח — חשבונית, חשבון עסקה או הצעת מחיר */}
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
                  // the quote now reads "נשלחה ללקוח" — a failed reload must not read as a failed send
                  if (sendInv.doc.title === 'הצעת מחיר') changed().catch(() => {});
                })}>שלח</Button>
              </div>
              {sendInv.sent && <p className="text-xs" style={{ color: '#006e00' }}>נשלח אל <span dir="ltr">{sendInv.sent}</span> ✓</p>}
            </div>
            <div className="flex gap-2 flex-wrap">
              {waNumber(sendInv.phone) && (
                <a href={`https://wa.me/${waNumber(sendInv.phone)}?text=${encodeURIComponent(docText(sendInv.doc))}`} target="_blank" rel="noreferrer"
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
            <p className="text-xs text-muted">וואטסאפ נפתח עם הודעה מוכנה למספר של הלקוח — השליחה עצמה בלחיצה שלכם.{sendInv.doc.shared ? ` אחרי שליחה בכל אחת מהדרכים, ${sendInv.doc.sharedNote} גם ללקוח בעמוד ההזמנות שלו באתר.` : ''}</p>
            <ErrorNote error={error} />
          </div>
        )}
      </Modal>

      {/* הפקת חשבון עסקה להזמנה — לפני תשלום */}
      <Modal open={!!proforma} onClose={() => setProforma(null)} title="להפיק חשבון עסקה?">
        {proforma && (
          <div className="space-y-3">
            <p className="text-sm">יופק ב{docs.name} חשבון עסקה על היתרה לתשלום, <b>{ils(proforma.left)}</b>, עבור ״{proforma.description}״.</p>
            <p className="text-sm text-muted">חשבון עסקה הוא בקשה לתשלום ואינו חשבונית מס — חשבונית מס-קבלה מופקת כרגיל כשהתשלום נרשם. המסמך לא נשלח ללקוח מעצמו, והלקוח לא רואה אותו באתר עד שתשלחו: אחרי ההפקה שולחים אותו מכאן בלחיצה על ״שלח״.</p>
            {proforma.proforma_number && (
              <p className="text-sm rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">להזמנה כבר הופק חשבון עסקה {proforma.proforma_number}. הפקה נוספת תציג כאן את החדש; הקודם נשאר ב{docs.name}.</p>
            )}
            {docs.mode !== 'live' && <p className="text-xs text-muted">סביבת בדיקות — המסמך יופק בחשבון הבדיקות של {docs.name}.</p>}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                const r = await adminApi.post(`/crm/orders/${proforma.id}/proforma`);
                await changed();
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
            <p className="text-sm">תופק חשבונית מס-קבלה ב{docs.name} על <b>{ils(issueInv.amount)}</b> ({METHODS[issueInv.method]}, {fmtD(issueInv.paid_on)}){partyOf(orderById(issueInv.order_id)).email ? <> ותישלח ל-<span dir="ltr">{partyOf(orderById(issueInv.order_id)).email}</span></> : ''}.</p>
            <p className={`text-xs rounded-[10px] px-3 py-2 ${docs.mode === 'test' ? 'bg-[#FEF4D6] text-[#92400E]' : 'bg-off-bg text-off'}`}>
              {docs.mode === 'test' ? 'סביבת בדיקות — מסמך בדיקה, לא חשבונית אמיתית.' : 'מסמך חשבונאי אמיתי. אי אפשר למחוק אותו — ביטול רק בחשבונית זיכוי.'}
            </p>
            {issueInv.retry && (
              <p className="text-xs rounded-[10px] px-3 py-2 bg-[#FEF4D6] text-[#92400E]">
                הפקה קודמת לתשלום הזה לא הושלמה, וייתכן שהחשבונית כבר קיימת ב{docs.name}. בדקו שם לפני שממשיכים — הפקה חוזרת תיצור חשבונית נוספת.
              </p>
            )}
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                await adminApi.post(`/crm/payments/${issueInv.id}/invoice`, issueInv.retry ? { retry: true } : {});
                setIssueInv(null);
                await changed();
              })}>כן, הפק חשבונית</Button>
              <Button variant="ghost" onClick={() => setIssueInv(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* הזמנת בדיקה של ₪1 — מנהל-על בלבד, רק אחרי אישור */}
      <Modal open={!!testOrder} onClose={() => setTestOrder(null)} title="הזמנת בדיקה של ₪1">
        {testOrder && (
          <div className="space-y-3">
            <p className="text-sm">תיפתח בכרטיס הזה <b>הזמנה אמיתית על סך ₪1</b> (״בדיקת מערכת — הזמנת ניסיון״). אחר כך משלמים אותה כמו כל הזמנה — בכרטיס אשראי או ברישום תשלום — ומפיקים לה חשבונית. החשבונית יוצאת על שם בעל הכרטיס הזה, ולכן פותחים אותה בכרטיס שלכם (או בכרטיס שאינו מקושר לחשבון לקוח).</p>
            <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">
              {modesKnown && docs.mode === 'test' && cardcom.mode !== 'live'
                ? 'השרת הזה עובד מול סביבות הבדיקה: החיוב והחשבונית יהיו של בדיקה, לא אמיתיים.'
                : 'זה אמיתי: חיוב בכרטיס יהיה חיוב של ₪1 בפועל, והחשבונית תהיה חשבונית מס אמיתית שנרשמת בספרים. חשבונית שהופקה אפשר רק לבטל בחשבונית זיכוי.'}
            </p>
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button disabled={busy} onClick={() => run(async () => {
                await adminApi.post(`/crm/leads/${testOrder.leadId}/test-order`);
                setTestOrder(null);
                await changed();
              })}>כן, פתח הזמנה של ₪1</Button>
              <Button variant="ghost" onClick={() => setTestOrder(null)}>ביטול</Button>
            </div>
          </div>
        )}
      </Modal>

      {/* ביטול חשבונית — רק אחרי אישור */}
      <Modal open={!!cancelInv} onClose={() => setCancelInv(null)} title="לבטל את החשבונית?">
        {cancelInv && (() => {
          // תשלום בכרטיס דרך קארדקום שהכסף שלו עוד לא הוחזר: חובה לבחור מה קורה עם הכסף
          // השורה החיה של התשלום (ולא הצילום מרגע פתיחת החלון): אחרי ניסיון שנכשל
          // ייתכן שהכסף כבר הוחזר, או שהתשובה מקארדקום אבדה — החלון חייב להראות את זה.
          const live = (lead?.orders || []).flatMap((o) => o.payments || []).find((x) => x.id === cancelInv.p.id);
          const cp = live ? { ...cancelInv.p, ...live } : cancelInv.p;
          const byCard = cp.method === 'credit' && !!cp.cardcom_tx_id;
          const refunded = cp.refund_state === 'done';
          const mustChoose = byCard && !refunded;
          const lost = mustChoose && cp.refund_state === 'issuing'; // ניסיון החזר קודם בלי תשובה
          return (
          <div className="space-y-3">
            <p className="text-sm">חשבונית <b>{cancelInv.p.doc_number}</b> על סך <b>{ils(cancelInv.p.amount)}</b> תבוטל: {docs.name} תפיק עבורה <b>חשבונית זיכוי</b>, והתשלום יוסר מההזמנה (היתרה לתשלום תגדל בהתאם).</p>
            {mustChoose && (
              <div className="space-y-1.5">
                <div className="text-sm font-semibold">מה קורה עם הכסף?</div>
                {lost && <p className="text-xs rounded-[10px] bg-[#fde8ec] text-[#e11d48] px-3 py-2">ניסיון קודם להחזיר לכרטיס לא קיבל תשובה מקארדקום, וייתכן שהכסף כבר הוחזר. <b>לפני שבוחרים</b>, בדקו באתר קארדקום אם נרשמה עסקת זיכוי.</p>}
                {lost && (
                  <label className="flex items-start gap-2 text-sm cursor-pointer">
                    <input type="radio" name="cancel-refund" className="mt-1" checked={cancelInv.refund === 'already'} onChange={() => setCancelInv({ ...cancelInv, refund: 'already' })} />
                    <span>כבר הוחזר — מצאתי את עסקת הזיכוי באתר קארדקום (לא יישלח החזר נוסף)</span>
                  </label>
                )}
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input type="radio" name="cancel-refund" className="mt-1" checked={cancelInv.refund === 'card'} onChange={() => setCancelInv({ ...cancelInv, refund: 'card' })} />
                  {lost
                    ? <span>לא הוחזר — בדקתי באתר קארדקום ואין עסקת זיכוי; לשלוח שוב החזר של <b>{ils(cp.amount)}</b> לכרטיס</span>
                    : <span>להחזיר <b>{ils(cp.amount)}</b> לכרטיס האשראי של הלקוח (דרך קארדקום)</span>}
                </label>
                <label className="flex items-start gap-2 text-sm cursor-pointer">
                  <input type="radio" name="cancel-refund" className="mt-1" checked={cancelInv.refund === 'none'} onChange={() => setCancelInv({ ...cancelInv, refund: 'none' })} />
                  <span>ללא החזר לכרטיס (הכסף הוחזר או יוחזר בדרך אחרת, או שאינו מוחזר)</span>
                </label>
              </div>
            )}
            <p className="text-xs rounded-[10px] bg-[#FEF4D6] text-[#92400E] px-3 py-2">
              אי אפשר לבטל את הביטול.
              {refunded && ' הכסף כבר הוחזר לכרטיס; נשאר להפיק את חשבונית הזיכוי.'}
              {!byCard && ' הכסף עצמו אינו מוחזר ללקוח מכאן — החזר, אם צריך, מבצעים בנפרד.'}
              {mustChoose && cancelInv.refund === 'card' && ' הכסף יוחזר לכרטיס קודם; אם קארדקום ידחה את ההחזר, החשבונית לא תבוטל.'}
              {cp.credit_state === 'issuing' && ' ביטול קודם לא הושלם: המערכת תבדוק קודם אם חשבונית הזיכוי כבר קיימת.'}
            </p>
            <Input placeholder="סיבת הביטול (לשימוש פנימי)" maxLength={255} value={cancelInv.reason} onChange={(e) => setCancelInv({ ...cancelInv, reason: e.target.value })} />
            <ErrorNote error={error} />
            <div className="flex gap-2">
              <Button variant="danger" disabled={busy || (mustChoose && !cancelInv.refund)} onClick={() => run(async () => {
                try {
                  await adminApi.post(`/crm/payments/${cancelInv.p.id}/cancel-invoice`, { reason: cancelInv.reason, ...(mustChoose ? { refund: cancelInv.refund, ...(lost && cancelInv.refund === 'card' ? { refund_checked: true } : {}) } : {}) });
                  setCancelInv(null);
                } catch (e) {
                  // נכשל: מצב הכסף אולי השתנה (הוחזר / תשובה אבדה) — הבחירה מתאפסת,
                  // והחלון מציג את השורה המעודכנת. מי שרוצה לנסות שוב בוחר מחדש.
                  setCancelInv((c) => (c ? { ...c, refund: null } : c));
                  throw e;
                } finally {
                  // גם אחרי כישלון השורה צריכה להתעדכן; כישלון של הרענון לא מסתיר את השגיאה המקורית
                  try { await changed(); } catch { /* הרשימה תתרענן בפעולה הבאה */ }
                }
              })}>{mustChoose && cancelInv.refund === 'card' ? (lost ? 'כן, שלח שוב החזר ובטל חשבונית' : 'כן, החזר לכרטיס ובטל חשבונית') : 'כן, בטל חשבונית'}</Button>
              <Button variant="ghost" onClick={() => setCancelInv(null)}>השאר כמו שהיא</Button>
            </div>
          </div>
          );
        })()}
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
                  הפק חשבונית מס-קבלה ב{docs.name}{partyOf(orderById(payForm.orderId)).email ? <> ושלח ל-<span dir="ltr">{partyOf(orderById(payForm.orderId)).email}</span></> : ''}
                  <span className="block text-xs text-muted">{docs.mode === 'test' ? 'סביבת בדיקות — מסמך בדיקה, לא חשבונית אמיתית.' : 'מסמך חשבונאי אמיתי — ביטול רק בחשבונית זיכוי.'}</span>
                </span>
              </label>
            )}
            {payForm.method === 'credit' && cardcom.card && !canInvoice('credit') && (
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
                await changed();
              })}>{canInvoice(payForm.method) && payForm.invoice ? 'שמירה והפקת חשבונית' : 'שמירה'}</Button>
          </div>
        )}
      </Modal>
    </>
  );

  return { section, modals, openNew, openNewQuote, busy };
}
