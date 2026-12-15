// Supplier invoices: the pure rules (no network, no database, no files).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'mysql://u:p@localhost:3306/x';
const { sniffFile, safeName, cleanFields, missingForApproval, fieldsFromReading, sendBlocker } = await import('../src/services/supplierInvoices.js');
const { expenseBody, sumitSupplier } = await import('../src/services/sumit.js');

test('sniffFile: the kind of a file comes from its bytes, never from its name', () => {
  assert.deepEqual(sniffFile(Buffer.from('%PDF-1.7 ....')), { ext: 'pdf', mime: 'application/pdf' });
  assert.equal(sniffFile(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])).ext, 'jpg');
  assert.equal(sniffFile(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])).ext, 'png');
  assert.equal(sniffFile(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])).ext, 'webp');
  assert.equal(sniffFile(Buffer.from('MZ this is a program')), null);
  assert.equal(sniffFile(Buffer.from('<html><script>')), null);
  assert.equal(sniffFile('not a buffer'), null);
});

test('safeName: only the last path part, no control characters, never empty', () => {
  assert.equal(safeName('C:\\Users\\me\\Desktop\\חשבונית 12.pdf', 'pdf'), 'חשבונית 12.pdf');
  assert.equal(safeName('../../etc/passwd', 'pdf'), 'passwd');
  assert.equal(safeName('a<b>:c\u0000d.pdf', 'pdf'), 'abcd.pdf');
  assert.equal(safeName('', 'jpg'), 'invoice.jpg');
});

test('cleanFields: what the office types is normalised; nonsense is refused', () => {
  const f = cleanFields({ supplier_name: '  בזק  ', supplier_tax_id: '52-003193-1', amount: '117.999', vat: '', invoice_date: '2026-12-01', paid_method: '' });
  assert.deepEqual(f, { supplier_name: 'בזק', supplier_tax_id: '520031931', amount: 118, vat: null, invoice_date: '2026-12-01', paid_method: null });
  assert.deepEqual(cleanFields({ note: 'x' }), { note: 'x' }); // only what was sent
  assert.throws(() => cleanFields({ amount: -5 }));
  assert.throws(() => cleanFields({ amount: 'abc' }));
  assert.throws(() => cleanFields({ invoice_date: '1/12/26' }));
  assert.throws(() => cleanFields({ paid_method: 'bitcoin' }));
});

test('missingForApproval: supplier, date, amount and category are required', () => {
  assert.deepEqual(missingForApproval({ supplier_name: 'א', invoice_date: '2026-12-01', amount: 10, category: 'משרד' }), []);
  assert.equal(missingForApproval({}).length, 4);
  assert.equal(missingForApproval({ supplier_name: 'א', invoice_date: '2026-12-01', amount: 0, category: 'משרד' }).length, 1);
  assert.equal(missingForApproval({ supplier_name: 'א', invoice_date: '2026-12-01', amount: 10, vat: 20, category: 'משרד' }).length, 1);
});

test('fieldsFromReading: what Claude read is re-validated; a bad value is dropped, not stored', () => {
  const f = fieldsFromReading({ supplier_name: 'בזק', supplier_tax_id: '520031931', invoice_number: '991', invoice_date: '01/12/2026', amount: 118, vat: 500, category: 'תקשורת וטלפון', paid_method: 'paypal' });
  assert.equal(f.supplier_name, 'בזק');
  assert.equal(f.invoice_date, null); // not YYYY-MM-DD → left for the office
  assert.equal(f.amount, 118);
  assert.equal(f.vat, null); // VAT larger than the total cannot be right
  assert.equal('paid_method' in f, false); // an unknown method is dropped
  assert.deepEqual(fieldsFromReading(null), {});
});

test('sendBlocker: an expense goes to Sumit only approved, paid, and on a server that uses Sumit', () => {
  const on = { on: true, configured: true };
  const r = { status: 'approved', sumit_status: 'none', paid_method: 'cash' };
  assert.equal(sendBlocker(r, on), null);
  assert.equal(sendBlocker({ ...r, sumit_status: 'failed' }, on), null); // a refused one may be sent again
  assert.equal(sendBlocker({ ...r, sumit_status: 'issuing' }, on), null); // a stuck one is checked and completed
  assert.match(sendBlocker({ ...r, paid_method: null }, on), /שולמה/);
  assert.match(sendBlocker({ ...r, deleted_at: '2026-12-15' }, on), /נמחקה/); // a deleted invoice is never sent
  assert.match(sendBlocker({ ...r, status: 'draft' }, on), /מאשרים/);
  assert.match(sendBlocker({ ...r, sumit_status: 'sent' }, on), /כבר נשלחה/);
  assert.match(sendBlocker(r, { on: false, configured: false }), /בזימנא בלבד/);
  assert.match(sendBlocker(r, { on: true, configured: false }), /חסרים/);
});

test('sumitSupplier: one supplier card per ח.פ. — or per name when there is none', () => {
  assert.deepEqual(sumitSupplier({ name: 'בזק', taxId: '52-003193-1' }), { ExternalIdentifier: 'ZS520031931', SearchMode: 2, Name: 'בזק', CompanyNumber: '520031931' });
  const a = sumitSupplier({ name: ' מכולת  השכונה ' });
  assert.match(a.ExternalIdentifier, /^ZS-[0-9a-z]+$/);
  assert.equal(a.ExternalIdentifier, sumitSupplier({ name: 'מכולת השכונה' }).ExternalIdentifier);
  assert.notEqual(a.ExternalIdentifier, sumitSupplier({ name: 'מכולת אחרת' }).ExternalIdentifier);
});

test('expenseBody: one VAT-inclusive line, the payment that Sumit insists on, our reference, the file', () => {
  const b = expenseBody({ supplierName: 'בזק', supplierTaxId: '520031931', invoiceNumber: '991', invoiceDate: '2026-12-01', amount: 118, category: 'תקשורת וטלפון', paidMethod: 'transfer', paidOn: '2026-12-03', ref: 'חשבונית ספק 5 בזימנא', file: { bytes: Buffer.from('%PDF-x'), name: 'a.pdf' } });
  assert.equal(b.ExpenseNumber, '991');
  assert.equal(b.Date, '2026-12-01');
  assert.equal(b.Description, 'חשבונית ספק 5 בזימנא');
  assert.deepEqual(b.Lines, [{ Item: { Name: 'תקשורת וטלפון', SearchMode: 3 }, Amount: 118 }]);
  assert.deepEqual(b.Payments, [{ Amount: 118, Type: 3, Details_BankTransfer: { DueDate: '2026-12-03' } }]);
  assert.equal(Buffer.from(b.ExpenseFile, 'base64').toString(), '%PDF-x');
  assert.equal(b.ExpenseFilename, 'a.pdf');
  assert.equal(b.IsDraft, undefined);
  assert.throws(() => expenseBody({ supplierName: 'x', amount: 10, category: 'c', paidMethod: null })); // unpaid is never sent
  assert.throws(() => expenseBody({ supplierName: 'x', amount: 0, category: 'c', paidMethod: 'cash' }));
});

// ── by email ──
const { invoiceAttachments, senderOf, emailAnswer } = await import('../src/services/supplierInvoiceEmail.js');
const pdf = (n = 100) => Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(n, 0x20)]);
const jpg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 1)]);

test('invoiceAttachments: PDFs and real photos are kept; logos, signatures and other files are not', () => {
  const parsed = { attachments: [
    { filename: 'invoice.pdf', content: pdf() },
    { filename: 'logo.jpg', content: jpg(3000) }, // too small to be an invoice
    { filename: 'scan.jpg', content: jpg(60_000) },
    { filename: 'inline.jpg', content: jpg(60_000), contentDisposition: 'inline' }, // part of the mail body
    { filename: 'run.exe', content: Buffer.from('MZ............') },
    { filename: 'empty.pdf', content: Buffer.alloc(0) },
    { filename: null, content: pdf() },
  ] };
  assert.deepEqual(invoiceAttachments(parsed).map((a) => a.name), ['invoice.pdf', 'scan.jpg', 'email.pdf']);
  assert.deepEqual(invoiceAttachments({}), []);
  assert.deepEqual(invoiceAttachments(null), []);
});

test('senderOf: the From address, lower-cased', () => {
  assert.equal(senderOf({ from: { value: [{ address: ' Boss@Example.COM ' }] } }), 'boss@example.com');
  assert.equal(senderOf({}), null);
});

test('emailAnswer: says what was stored, what was not, and where to approve', () => {
  const t = emailAnswer([
    { ok: true, name: 'a.pdf', invoice: { supplier_name: 'בזק', invoice_number: '991', amount: '118.00', file_name: 'a.pdf', ai_note: null } },
    { ok: false, name: 'b.pdf', error: 'הקובץ הזה כבר הועלה' },
  ], 'https://x/admin/supplier-invoices');
  assert.match(t, /החשבונית נשמרה וממתינה לאישור/);
  assert.match(t, /בזק · חשבונית 991 · ₪118\.00/);
  assert.match(t, /b\.pdf: לא נשמר — הקובץ הזה כבר הועלה/);
  assert.match(t, /https:\/\/x\/admin\/supplier-invoices$/);
  assert.match(emailAnswer([], 'u'), /לא מצאתי במייל קובץ/);
});

// ── the same invoice twice ──
const { supplierKey, sameInvoice, looksDuplicate, duplicateMap } = await import('../src/services/supplierInvoices.js');

test('supplierKey: by ח.פ. when there is one, else by name — case, spacing and punctuation aside', () => {
  assert.equal(supplierKey({ supplier_tax_id: '52-003193-1', supplier_name: 'בזק' }), 't:520031931');
  assert.equal(supplierKey({ supplier_name: 'Anthropic, PBC' }), supplierKey({ supplier_name: ' anthropic  PBC ' }));
  assert.notEqual(supplierKey({ supplier_name: 'Anthropic' }), supplierKey({ supplier_name: 'Anthropic PBC' }));
  assert.equal(supplierKey({}), null);
});

test('sameInvoice: same supplier + same number, amounts not contradicting → one invoice (its receipt joins it)', () => {
  const inv = { supplier_name: 'Anthropic, PBC', invoice_number: 'HMVTNTJJ-0006', amount: '289.00' };
  assert.equal(sameInvoice(inv, { supplier_name: 'Anthropic, PBC', invoice_number: 'hmvtntjj-0006 ', amount: 289 }), true);
  assert.equal(sameInvoice(inv, { ...inv, amount: null }), true); // the second file had no readable amount
  assert.equal(sameInvoice(inv, { ...inv, amount: 300 }), false); // a different amount is not the same document
  assert.equal(sameInvoice(inv, { ...inv, supplier_name: 'OpenAI' }), false);
  assert.equal(sameInvoice(inv, { ...inv, invoice_number: 'HMVTNTJJ-0007' }), false);
  assert.equal(sameInvoice({ ...inv, invoice_number: null }, { ...inv, invoice_number: null }), false); // no number → never merged
});

test('looksDuplicate / duplicateMap: what is worth a warning but not a merge', () => {
  const a = { id: 1, supplier_name: 'בזק', invoice_number: '991', amount: 118, invoice_date: '2026-12-01' };
  const b = { id: 2, supplier_name: 'בזק', invoice_number: '991', amount: 236, invoice_date: '2026-12-01' }; // same number, other amount
  const c = { id: 3, supplier_name: 'מכולת', invoice_number: null, amount: 50, invoice_date: '2026-12-02' };
  const d = { id: 4, supplier_name: 'מכולת', invoice_number: null, amount: 50, invoice_date: '2026-12-02' }; // no number: same amount and day
  const e = { id: 5, supplier_name: 'מכולת', invoice_number: null, amount: 50, invoice_date: '2026-12-03' }; // another day
  const f = { id: 6, supplier_name: 'בזק', invoice_number: '992', amount: 118, invoice_date: '2026-12-01' }; // next month's bill
  assert.equal(looksDuplicate(a, b), true);
  assert.equal(looksDuplicate(c, d), true);
  assert.equal(looksDuplicate(c, e), false);
  assert.equal(looksDuplicate(a, f), false);
  assert.equal(looksDuplicate(a, c), false);
  const m = duplicateMap([a, b, c, d, e, f]);
  assert.deepEqual([m.get(1), m.get(2), m.get(3), m.get(4), m.get(5), m.get(6)], [[2], [1], [4], [3], undefined, undefined]);
});

test('emailAnswer: an invoice and its receipt in one mail are reported as one invoice with two files', () => {
  const inv = { id: 7, supplier_name: 'Anthropic, PBC', invoice_number: 'HMVTNTJJ-0006', amount: '289.00', file_name: 'Invoice.pdf', ai_note: null };
  const t = emailAnswer([{ ok: true, name: 'Invoice.pdf', invoice: inv }, { ok: true, name: 'Receipt.pdf', invoice: { ...inv, merged: true } }], 'u');
  assert.match(t, /^החשבונית נשמרה וממתינה לאישור:/);
  assert.equal(t.split('\n').filter((l) => l.startsWith('•')).length, 1);
  assert.match(t, /2 קבצים של אותה חשבונית/);
});
