// Public payment endpoints — no login: the customer holds an unguessable pay token
// (crm_orders.pay_token) from the link we sent them, and Cardcom calls the webhook.
// Nothing here trusts what it is told: every outcome is re-read from Cardcom by
// services/cardcom.js settle() before a payment is recorded.
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { errors } from '../../config/errors.js';
import { query } from '../../db/pool.js';
import { requireAdmin } from '../middleware.js';
import { orderWithLead, createPaymentPage, settle, cardcomStatus, cardAllowedForOrder, maxPayments } from '../../services/cardcom.js';

export const payRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, limit: 40, standardHeaders: true, legacyHeaders: false });
const TOKEN = /^[a-f0-9]{32}$/;
const baseUrl = (req) => `${req.protocol}://${req.get('host')}`;

// What the pay page shows: who, what, how much is still due. No account data.
async function summary(token) {
  if (!TOKEN.test(String(token || ''))) throw errors.notFound();
  const found = await orderWithLead('o.pay_token = ?', token);
  if (!found) throw errors.notFound();
  const { order, lead, due } = found;
  let items = null;
  try { items = order.items ? JSON.parse(order.items) : null; } catch { items = null; }
  return {
    order_id: order.id,
    name: lead?.name || '',
    description: order.description,
    items: Array.isArray(items) ? items.map((i) => ({ label: i.label, qty: i.qty, total: i.total })) : null,
    amount: Number(order.amount),
    paid: Number(order.paid),
    due: Math.max(0, due),
    cancelled: order.status === 'cancelled',
    max_payments: await maxPayments(),
    test: (await cardcomStatus()).mode === 'test',
    // Paying by card is switched off on this server (services/cardcom.js) — the page says so instead of offering it.
    // (The superadmin's ₪1 test order stays payable — cardAllowedForOrder.)
    card_off: !(await cardAllowedForOrder(order)),
  };
}

payRouter.get('/pay/:token', limiter, async (req, res, next) => {
  try { res.json(await summary(req.params.token)); } catch (e) { next(e); }
});

// Open Cardcom's hosted payment page for what is still due → the URL to send the browser to.
payRouter.post('/pay/:token/start', limiter, async (req, res, next) => {
  try {
    if (!TOKEN.test(String(req.params.token || ''))) throw errors.notFound();
    // A TEST-mode server shares the database (and the pay tokens) with production,
    // and a sandbox payment is recorded like money: a customer who swapped the host
    // of their link could "pay" a real order with a published test card. So on a
    // test-mode server only a logged-in superadmin may open a payment page.
    let actor = 'customer';
    if ((await cardcomStatus()).mode === 'test') {
      const ok = await new Promise((resolve) => requireAdmin(req, res, (err) => resolve(!err && req.auth?.role === 'superadmin')));
      if (!ok) throw errors.forbidden('סביבת בדיקות — תשלום כאן זמין רק למנהל מחובר');
      actor = 'admin-test';
    }
    // After a failed/cancelled attempt the old page may be dead — open a new one.
    const fresh = ['fail', 'cancel'].includes(String(req.body?.after || ''));
    const r = await createPaymentPage({ payToken: req.params.token, baseUrl: baseUrl(req), actor, fresh });
    res.status(201).json({ url: r.url });
  } catch (e) { next(e); }
});

// The customer's return from Cardcom: verify that page with Cardcom now (the webhook
// may not have arrived yet) and report the order's state.
payRouter.get('/pay/:token/status', limiter, async (req, res, next) => {
  try {
    const s = await summary(req.params.token);
    let result = null;
    const txId = Number(req.query.t);
    if (Number.isInteger(txId) && txId > 0) {
      const [tx] = await query('SELECT id, status, doc_url FROM cardcom_transactions WHERE id = ? AND order_id = ?', [txId, s.order_id]);
      // Cardcom slow or answering garbage must not turn into "invalid link" for a
      // customer who has just paid: report what we know and let the page re-check.
      if (tx) {
        try { result = await settle(tx.id); } catch (e) {
          console.warn(`[cardcom] status tx ${tx.id}: ${e.message}`);
          result = { status: tx.status === 'paid' ? 'paid' : 'pending', doc_url: tx.doc_url, unverified: true };
        }
      }
    }
    res.json({ ...(result ? await summary(req.params.token) : s), payment: result ? { status: result.status, doc_url: result.doc_url || null } : null });
  } catch (e) { next(e); }
});

// Cardcom's server-to-server notice. The body is ignored on purpose — `t` only says
// WHICH page to go and verify. Always 200, so Cardcom doesn't retry a handled notice.
const webhook = async (req, res) => {
  const txId = Number(req.query.t);
  try { if (Number.isInteger(txId) && txId > 0) await settle(txId); } catch (e) { console.error(`[cardcom] webhook tx ${txId}: ${e.message}`); }
  res.json({ ok: true });
};
payRouter.post('/cardcom/webhook', limiter, webhook);
payRouter.get('/cardcom/webhook', limiter, webhook);
