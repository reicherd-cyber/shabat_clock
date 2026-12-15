// The reminder to renew Sumit's connection to the Tax Authority (pure part).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const { taxLinkReminder } = await import('../src/services/sumitTaxLink.js');

test('reminders come 21, 14, 7, 3, 2, 1 days before and on the day — not in between', () => {
  const until = '2027-03-15';
  assert.equal(taxLinkReminder(until, '2026-12-15'), null); // three months away
  assert.equal(taxLinkReminder(until, '2027-02-22').days, 21);
  assert.equal(taxLinkReminder(until, '2027-02-23'), null);
  assert.equal(taxLinkReminder(until, '2027-03-01').days, 14);
  assert.equal(taxLinkReminder(until, '2027-03-08').days, 7);
  assert.equal(taxLinkReminder(until, '2027-03-10'), null);
  assert.match(taxLinkReminder(until, '2027-03-14').subject, /פג מחר/);
  assert.match(taxLinkReminder(until, '2027-03-15').subject, /פג היום/);
  assert.match(taxLinkReminder(until, '2027-03-08').text, /15\/03\/2027/);
});

test('once it has run out, the reminder comes every day and says invoices have no allocation number', () => {
  for (const d of ['2027-03-16', '2027-03-20', '2027-04-30']) {
    const r = taxLinkReminder('2027-03-15', d);
    assert.ok(r.days < 0);
    assert.match(r.subject, /בלי מספר הקצאה/);
  }
});

test('no date, or a malformed one, means no reminder (never a crash)', () => {
  assert.equal(taxLinkReminder('', '2027-03-01'), null);
  assert.equal(taxLinkReminder('15/03/2027', '2027-03-01'), null);
  assert.equal(taxLinkReminder('2027-03-15', ''), null);
});
