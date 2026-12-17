// Public quote page endpoints — no login: the customer holds the quote's unguessable
// token from the link the office sent (crm_quotes.token). They can read the quote
// and approve it; approving writes an ordinary order on their sales card and tells
// the office. Nothing is charged here — payment is the order's own pay page.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { errors } from '../../config/errors.js';
import { query } from '../../db/pool.js';
import { logAction } from '../../services/audit.js';
import { quoteWithLead, quoteLines, approveQuote } from '../../services/quotes.js';
import { cardPayStatus, ensurePayToken } from '../../services/cardcom.js';
import { getSetting } from '../../services/settings.js';

// The document's letterhead and its VAT line — the same details the proforma
// (חשבון עסקה) carries. Settings, so they are changed without a deploy.
async function letterhead() {
  const s = async (k, d) => String(await getSetting(k, d) ?? '').trim() || d; // an empty setting is a missing one
  // An empty or nonsensical setting is a missing one — never a document saying "מע״מ 0%".
  const rawVat = String(await getSetting('business.vat_percent', '') ?? '').trim();
  const vat = rawVat === '' ? 18 : Number(rawVat);
  return {
    business: {
      name: await s('business.name', 'סמארט קונטרול D&S בע"מ'),
      address: await s('business.address', 'שומרי אמונים 10, ירושלים'),
      phone: await s('business.phone', '04-3131481'),
      tax_id: await s('business.tax_id', '517415204'),
    },
    vat_percent: Number.isFinite(vat) && vat > 0 && vat < 100 ? vat : 18,
  };
}

export const quoteRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false });
const approveLimiter = rateLimit({ windowMs: 60_000, limit: 6, standardHeaders: true, legacyHeaders: false });
const TOKEN = /^[a-f0-9]{32}$/;

// What the page shows: who it is for, what is offered, for how much, until when —
// and, once approved, the order it became (with its pay page while something is due).
async function summary(token) {
  if (!TOKEN.test(String(token || ''))) throw errors.notFound();
  const q = await quoteWithLead('q.token = ?', token);
  if (!q) throw errors.notFound();
  const { items, discount } = quoteLines(q);
  let payPath = null;
  let orderGone = false; // the order this quote became was cancelled or removed since
  if (q.state === 'approved' && q.order_id) {
    const [o] = await query(
      `SELECT o.status, o.amount - COALESCE((SELECT SUM(p.amount) FROM crm_payments p WHERE p.order_id = o.id AND p.deleted_at IS NULL), 0) AS due
         FROM crm_orders o WHERE o.id = ? AND o.deleted_at IS NULL`, [q.order_id]);
    orderGone = !o || o.status === 'cancelled';
    if (!orderGone && Number(o.due) > 0.005 && (await cardPayStatus()).card) payPath = `/pay/${await ensurePayToken(q.order_id)}`;
  }
  return {
    number: q.id,
    name: q.lead_name || '',
    email: q.lead_email || '',
    ...(await letterhead()),
    description: q.description,
    items, discount,
    amount: q.amount,
    notes: q.notes || null,
    valid_until: q.valid_until,
    created_at: q.created_at,
    state: q.state,
    version: q.version,
    // Not sent by the office yet: the page is a preview — it cannot be approved from here.
    sent: Boolean(q.sent_at),
    order_id: q.state === 'approved' ? q.order_id : null,
    order_cancelled: orderGone,
    pay_path: payPath,
  };
}

quoteRouter.get('/quote/:token', limiter, async (req, res, next) => {
  try { res.json(await summary(req.params.token)); } catch (e) { next(e); }
});

quoteRouter.post('/quote/:token/approve', approveLimiter, async (req, res, next) => {
  try {
    if (!TOKEN.test(String(req.params.token || ''))) throw errors.notFound();
    const q = await quoteWithLead('q.token = ?', req.params.token);
    if (!q) throw errors.notFound();
    // `version` = the stamp of the quote as the customer's page showed it when they pressed approve.
    // The stamp on the order: the customer's own account when the sales card has one, as on an order they place themselves.
    const r = await approveQuote({ id: q.id, by: 'customer', actor: q.lead_user_id ? `user:${q.lead_user_id}` : 'system', seenVersion: req.body?.version });
    if (!r.already) {
      if (r.recovered) console.warn(`[quotes] quote ${q.id}: an approval that had broken off was completed (order ${r.order_id})`);
      await logAction({ type: 'system', id: null }, 'crm_quote_approve', 'crm_quote', q.id, { after: { by: 'customer', order_id: r.order_id, amount: q.amount } });
      // The office hears at once: an approved quote is an order waiting to be settled.
      import('../../monitor/health.js')
        .then((m) => m.alertAdmins(`quote_approved:${q.id}`, `הצעת מחיר אושרה — ${q.lead_name}`,
          `${q.lead_name} אישר/ה את הצעת מחיר ${q.id}: ${q.description} — ₪${q.amount} כולל מע״מ.\nנפתחה הזמנה ${r.order_id}. יש ליצור קשר להסדרת התשלום והאספקה.`))
        .catch((e) => console.error('[quotes] alert:', e.message));
    }
    res.status(r.already ? 200 : 201).json(await summary(req.params.token));
  } catch (e) { next(e); }
});
