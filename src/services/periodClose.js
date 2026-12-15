// Period close (סגירת תקופה): everything the bookkeeper needs to see before a VAT
// period is reported — what is still missing, and the totals to compare with Sumit.
// Nothing here is reported anywhere; the reports themselves are filed from Sumit.
//  - customer payments of the period that have no invoice, or whose invoice was not completed;
//  - supplier invoices waiting for approval, and approved ones that are not in Sumit;
//  - recurring expenses of the finance ledger with no invoice for their month;
//  - totals, and a ROUGH VAT estimate (not a tax computation — a sanity check).
import { query } from '../db/pool.js';
import { getSetting } from './settings.js';
import { occurrences } from './finance.js';
import { invoiceProvider } from './invoiceProvider.js';

const VAT_RATE = 0.18;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const MONTH_HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];

// Pure: the reporting periods ending with the one that contains `today`, newest first.
// `months` = 1 (monthly) or 2 (bi-monthly: Jan-Feb, Mar-Apr, …).
export function vatPeriods(today, months = 2, count = 8) {
  const step = Number(months) === 1 ? 1 : 2;
  let [y, m] = String(today).slice(0, 7).split('-').map(Number);
  m -= (m - 1) % step; // first month of the current period
  const out = [];
  for (let i = 0; i < count; i++) {
    const end = m + step - 1;
    out.push({
      key: `${y}-${pad(m)}`, from: `${y}-${pad(m)}-01`, to: `${y}-${pad(end)}-${pad(lastDay(y, end))}`,
      label: step === 1 ? `${MONTH_HE[m - 1]} ${y}` : `${MONTH_HE[m - 1]}–${MONTH_HE[end - 1]} ${y}`,
    });
    m -= step;
    if (m < 1) { m += 12; y -= 1; }
  }
  return out;
}

// Pure: recurring expenses whose bill is missing. `rules` = recurring expense entries of
// the ledger; `invoices` = supplier invoices linked to a rule ({ recurring_id, invoice_date }).
// A monthly rule needs an invoice dated in the same month; a yearly one, in the same year.
export function missingRecurring(rules, invoices, from, to, today) {
  const upTo = today && today < to ? today : to;
  const have = new Set((invoices || []).filter((i) => i.recurring_id && i.invoice_date).flatMap((i) => {
    const d = String(i.invoice_date).slice(0, 10);
    return [`${i.recurring_id}:${d.slice(0, 7)}`, `${i.recurring_id}:${d.slice(0, 4)}`];
  }));
  const out = [];
  for (const r of rules || []) {
    if (r.kind !== 'expense' || r.recurrence === 'once' || r.deleted_at) continue;
    for (const d of occurrences(r, from, upTo)) {
      const key = r.recurrence === 'monthly' ? d.slice(0, 7) : d.slice(0, 4);
      if (!have.has(`${r.id}:${key}`)) out.push({ rule_id: r.id, title: r.title, category: r.category, amount: Number(r.amount), due: d, recurrence: r.recurrence });
    }
  }
  return out.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.title.localeCompare(b.title)));
}

// Pure: a rough VAT picture from gross income and the VAT read off supplier invoices.
export function vatEstimate(invoicedGross, inputVat) {
  const output = round2((Number(invoicedGross) || 0) * VAT_RATE / (1 + VAT_RATE));
  const input = round2(Number(inputVat) || 0);
  return { output, input, payable: round2(output - input), rate: VAT_RATE };
}

const jerusalemToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });

async function recurringRules() {
  return query("SELECT id, kind, title, category, amount, recurrence, entry_date, end_date, deleted_at FROM finance_entries WHERE kind = 'expense' AND recurrence <> 'once' AND deleted_at IS NULL");
}
async function linkedInvoices() {
  return query("SELECT recurring_id, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date FROM supplier_invoices WHERE recurring_id IS NOT NULL AND deleted_at IS NULL AND invoice_date IS NOT NULL");
}
export async function recurringMissing(from, to, today = jerusalemToday()) {
  return missingRecurring(await recurringRules(), await linkedInvoices(), from, to, today);
}

export async function getPeriodClose({ from, to } = {}) {
  const today = jerusalemToday();
  const months = Number(await getSetting('finance.vat_period_months', '2')) === 1 ? 1 : 2;
  const periods = vatPeriods(today, months);
  const p = isDate(from) && isDate(to) && from <= to ? { from, to } : periods[0];

  const [income] = await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total,
            COALESCE(SUM(CASE WHEN doc_number IS NOT NULL THEN amount ELSE 0 END), 0) AS invoiced
       FROM crm_payments WHERE deleted_at IS NULL AND paid_on BETWEEN ? AND ?`, [p.from, p.to]);
  const noInvoice = await query(
    `SELECT pm.id, pm.order_id, o.lead_id, l.name AS customer, pm.amount, pm.method, DATE_FORMAT(pm.paid_on, '%Y-%m-%d') AS paid_on, pm.doc_type
       FROM crm_payments pm JOIN crm_orders o ON o.id = pm.order_id JOIN crm_leads l ON l.id = o.lead_id
      WHERE pm.deleted_at IS NULL AND pm.doc_number IS NULL AND pm.paid_on BETWEEN ? AND ?
      ORDER BY pm.paid_on, pm.id LIMIT 200`, [p.from, p.to]);
  const [credited] = await query(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total FROM crm_payments WHERE credit_state = 'done' AND DATE(credit_at) BETWEEN ? AND ?", [p.from, p.to]);
  const stuckCredits = await query(
    `SELECT pm.id, pm.order_id, o.lead_id, l.name AS customer, pm.amount, pm.doc_number
       FROM crm_payments pm JOIN crm_orders o ON o.id = pm.order_id JOIN crm_leads l ON l.id = o.lead_id
      WHERE pm.credit_state = 'issuing' ORDER BY pm.id LIMIT 50`);

  const [exp] = await query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(vat), 0) AS vat,
            COALESCE(SUM(CASE WHEN sumit_status = 'sent' THEN amount ELSE 0 END), 0) AS in_sumit
       FROM supplier_invoices WHERE deleted_at IS NULL AND status = 'approved' AND invoice_date BETWEEN ? AND ?`, [p.from, p.to]);
  const COLS = "id, supplier_name, invoice_number, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS invoice_date, amount, paid_method, sumit_status, sumit_error";
  const drafts = await query(`SELECT ${COLS} FROM supplier_invoices WHERE deleted_at IS NULL AND status = 'draft' ORDER BY id LIMIT 200`);
  const notInSumit = await query(
    `SELECT ${COLS} FROM supplier_invoices WHERE deleted_at IS NULL AND status = 'approved' AND sumit_status <> 'sent' AND invoice_date <= ? ORDER BY invoice_date, id LIMIT 200`, [p.to]);

  const missing = await recurringMissing(p.from, p.to, today);
  const taxLinkUntil = String(await getSetting('sumit.tax_link_until', '')).trim() || null;
  const open = noInvoice.length + stuckCredits.length + drafts.length + notInSumit.length + missing.length;
  return {
    period: { ...p, label: (periods.find((x) => x.from === p.from && x.to === p.to) || {}).label || null }, periods, months, today,
    sumit: invoiceProvider() === 'sumit', tax_link_until: taxLinkUntil,
    income: { count: Number(income.n), total: Number(income.total), invoiced: Number(income.invoiced), credited_count: Number(credited.n), credited_total: Number(credited.total) },
    expenses: { count: Number(exp.n), total: Number(exp.total), vat: Number(exp.vat), in_sumit: Number(exp.in_sumit) },
    vat: vatEstimate(income.invoiced, exp.vat),
    todo: { no_invoice: noInvoice, stuck_credits: stuckCredits, drafts, not_in_sumit: notInSumit, missing_recurring: missing },
    open,
  };
}

// Once a month, from the 5th: recurring expenses of LAST month that still have no
// invoice → one email to the superadmins. Remembered in settings (one per month).
export function previousMonth(today) {
  let [y, m] = String(today).slice(0, 7).split('-').map(Number);
  m -= 1; if (m < 1) { m = 12; y -= 1; }
  return { key: `${y}-${pad(m)}`, from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}`, label: `${MONTH_HE[m - 1]} ${y}` };
}
export async function runRecurringReminder(today) {
  if (Number(String(today).slice(8, 10)) < 5) return null;
  const month = String(today).slice(0, 7);
  const prev = previousMonth(today);
  const missing = await recurringMissing(prev.from, prev.to, today);
  const mark = await query("UPDATE settings SET setting_value = ? WHERE setting_key = 'finance.recurring_reminded' AND setting_value <> ?", [month, month]);
  if (!mark.affectedRows || !missing.length) return null;
  const { alertAdmins } = await import('../monitor/health.js');
  const lines = missing.map((x) => `• ${x.title} — ₪${x.amount.toLocaleString('he-IL')} (${x.due.split('-').reverse().join('/')})`);
  await alertAdmins(`recurring_invoices:${month}`, `חסרות חשבוניות להוצאות קבועות — ${prev.label}`,
    `להוצאות הקבועות האלה אין עדיין חשבונית עבור ${prev.label}:\n${lines.join('\n')}\n\nמעלים את החשבונית בדף «חשבוניות ספקים» ומשייכים אותה להוצאה הקבועה.`);
  return missing;
}
