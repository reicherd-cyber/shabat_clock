// Period close: the pure rules (periods, missing recurring invoices, the VAT estimate)
// and the pure rule of cancelling an invoice.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const { vatPeriods, missingRecurring, vatEstimate, previousMonth } = await import('../src/services/periodClose.js');
const { cancelBlocker } = await import('../src/services/invoicing.js');

test('vatPeriods: bi-monthly periods are Jan–Feb, Mar–Apr …, newest first, across the year boundary', () => {
  const p = vatPeriods('2027-01-10', 2, 3);
  assert.deepEqual(p.map((x) => [x.from, x.to]), [['2027-01-01', '2027-02-28'], ['2026-11-01', '2026-12-31'], ['2026-09-01', '2026-10-31']]);
  assert.equal(p[1].label, 'נובמבר–דצמבר 2026');
  assert.equal(vatPeriods('2026-12-15', 2, 1)[0].from, '2026-11-01'); // December belongs to Nov–Dec
  assert.equal(vatPeriods('2028-02-29', 2, 1)[0].to, '2028-02-29'); // leap year
});

test('vatPeriods: monthly', () => {
  const p = vatPeriods('2027-01-10', 1, 2);
  assert.deepEqual(p.map((x) => [x.from, x.to, x.label]), [['2027-01-01', '2027-01-31', 'ינואר 2027'], ['2026-12-01', '2026-12-31', 'דצמבר 2026']]);
});

const RULES = [
  { id: 1, kind: 'expense', title: 'בזק', category: 'תקשורת וטלפון', amount: '118.00', recurrence: 'monthly', entry_date: '2026-01-10', end_date: null },
  { id: 2, kind: 'expense', title: 'דומיין', category: 'תוכנה ושירותי ענן', amount: '90.00', recurrence: 'yearly', entry_date: '2025-11-20', end_date: null },
  { id: 3, kind: 'income', title: 'מנוי', amount: '50.00', recurrence: 'monthly', entry_date: '2026-01-01', end_date: null },
  { id: 4, kind: 'expense', title: 'חד פעמי', amount: '10.00', recurrence: 'once', entry_date: '2026-11-05', end_date: null },
];

test('missingRecurring: a monthly bill needs an invoice in its month, a yearly one in its year', () => {
  const none = missingRecurring(RULES, [], '2026-11-01', '2026-12-31', '2027-01-05');
  assert.deepEqual(none.map((m) => [m.title, m.due]), [['בזק', '2026-11-10'], ['דומיין', '2026-11-20'], ['בזק', '2026-12-10']]);
  const some = missingRecurring(RULES, [{ recurring_id: 1, invoice_date: '2026-11-28' }, { recurring_id: 2, invoice_date: '2026-03-02' }], '2026-11-01', '2026-12-31', '2027-01-05');
  assert.deepEqual(some.map((m) => [m.title, m.due]), [['בזק', '2026-12-10']]); // November has one; the yearly bill was invoiced this year
});

test('missingRecurring: a bill that is not due yet is not missing; income and one-time entries never are', () => {
  const m = missingRecurring(RULES, [], '2026-11-01', '2026-12-31', '2026-12-05');
  assert.deepEqual(m.map((x) => x.due), ['2026-11-10', '2026-11-20']); // December 10th has not come
  assert.ok(m.every((x) => x.title !== 'מנוי' && x.title !== 'חד פעמי'));
  assert.deepEqual(missingRecurring([], [], '2026-11-01', '2026-12-31', '2027-01-01'), []);
});

test('vatEstimate: output VAT is the VAT inside the gross income; payable = output − input', () => {
  assert.deepEqual(vatEstimate(1180, 36), { output: 180, input: 36, payable: 144, rate: 0.18 });
  assert.deepEqual(vatEstimate(0, 0), { output: 0, input: 0, payable: 0, rate: 0.18 });
  assert.equal(vatEstimate(118, 100).payable, -82); // a refund position is shown as it is
});

test('previousMonth: across the year boundary', () => {
  assert.deepEqual(previousMonth('2027-01-05'), { key: '2026-12', from: '2026-12-01', to: '2026-12-31', label: 'דצמבר 2026' });
  assert.equal(previousMonth('2027-03-31').to, '2027-02-28');
});

test('cancelBlocker: only an invoice Sumit issued, once, on a server that uses Sumit', () => {
  const p = { doc_number: 12475, doc_provider: 'sumit', doc_ext_id: 99, credit_state: null, doc_mode: 'live' };
  assert.equal(cancelBlocker(p, 'sumit', 'live'), null);
  assert.equal(cancelBlocker({ ...p, doc_mode: null }, 'sumit', 'live'), null); // issued before the column existed: a real document
  assert.match(cancelBlocker(p, 'sumit', 'test'), /בעסק אחר בסאמיט/); // a production document seen on the dev server
  assert.match(cancelBlocker({ ...p, doc_mode: 'test' }, 'sumit', 'live'), /בעסק אחר בסאמיט/);
  assert.equal(cancelBlocker({ ...p, credit_state: 'issuing' }, 'sumit', 'live'), null); // a stuck cancel is checked and completed
  assert.match(cancelBlocker({ ...p, credit_state: 'done' }, 'sumit', 'live'), /כבר בוטלה/);
  assert.match(cancelBlocker({ ...p, doc_number: null }, 'sumit', 'live'), /אין חשבונית/);
  assert.match(cancelBlocker({ ...p, doc_provider: 'cardcom' }, 'sumit', 'live'), /רק לחשבונית שהופקה בסאמיט/);
  assert.match(cancelBlocker({ ...p, doc_ext_id: null }, 'sumit', 'live'), /רק לחשבונית שהופקה בסאמיט/);
  assert.match(cancelBlocker(p, 'cardcom', 'live'), /אינו מפיק מסמכים בסאמיט/);
  assert.match(cancelBlocker(null, 'sumit', 'live'), /לא נמצא/);
});
