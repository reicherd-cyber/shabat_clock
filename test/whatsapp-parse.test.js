import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signatureValid, extractInbound, confirmWord, isGreeting, isStatusRequest, looksLikeQuestion } from '../src/whatsapp/parse.js';

const SECRET = 'app-secret';
const sign = (body) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

test('signatureValid: accepts the HMAC of the raw bytes, rejects anything else', () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');
  assert.equal(signatureValid(body, sign(body), SECRET), true);
  assert.equal(signatureValid(body, sign(body).toUpperCase(), SECRET), true); // hex case-insensitive
  assert.equal(signatureValid(body, sign(Buffer.from('{}')), SECRET), false);
  assert.equal(signatureValid(body, 'sha256=abc', SECRET), false);
  assert.equal(signatureValid(body, undefined, SECRET), false);
  assert.equal(signatureValid(body, sign(body), ''), false); // no secret = never valid
  assert.equal(signatureValid(body, sign(body), 'other'), false);
});

const payload = (messages, contacts = []) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', contacts, messages } }] }],
});

test('extractInbound: text, button reply, unsupported media; statuses ignored', () => {
  const p = payload([
    { id: 'wamid.1', from: '972501234567', timestamp: '1760000000', type: 'text', text: { body: 'כבה את הסלון' } },
    { id: 'wamid.2', from: '972501234567', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'confirm_yes', title: 'אישור ✅' } } },
    { id: 'wamid.3', from: '972501234567', type: 'image', image: { id: 'x' } },
  ], [{ wa_id: '972501234567', profile: { name: 'דוד' } }]);
  const out = extractInbound(p);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { waId: 'wamid.1', from: '972501234567', name: 'דוד', type: 'text', text: 'כבה את הסלון', buttonId: null, timestamp: 1760000000 });
  assert.equal(out[1].buttonId, 'confirm_yes');
  assert.equal(out[1].text, 'אישור ✅');
  assert.equal(out[2].text, null);
  assert.equal(out[2].type, 'image');

  const statusesOnly = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: 'wamid.1', status: 'delivered' }] } }] }] };
  assert.deepEqual(extractInbound(statusesOnly), []);
  assert.deepEqual(extractInbound({ object: 'page' }), []);
  assert.deepEqual(extractInbound(null), []);
});

test('confirmWord: Hebrew/English/digit yes-no, trailing punctuation tolerated', () => {
  for (const t of ['כן', 'אישור', 'מאשר', '1', 'OK', 'יאללה!', 'בסדר.']) assert.equal(confirmWord(t), 'yes', t);
  for (const t of ['לא', 'ביטול', 'בטל', '2', 'no', 'עצור']) assert.equal(confirmWord(t), 'no', t);
  for (const t of ['כן אבל רק הסלון', 'הדלק', '', null]) assert.equal(confirmWord(t), null, String(t));
});

test('intent helpers: greeting, status, question routing', () => {
  assert.equal(isGreeting('שלום'), true);
  assert.equal(isGreeting('ברוך הבא לזימנא'), true); // the tappable opening line of an empty chat
  assert.equal(isGreeting('היי!'), true);
  assert.equal(isGreeting('שלום, כבה את הסלון'), false);
  assert.equal(isStatusRequest('מצב'), true);
  assert.equal(isStatusRequest('מה המצב?'), true);
  assert.equal(isStatusRequest('מצב הסלון'), false);
  assert.equal(looksLikeQuestion('למה המכשיר מנותק'), true);
  assert.equal(looksLikeQuestion('הפלטה לא עובדת?'), true);
  assert.equal(looksLikeQuestion('כבה את הסלון'), false);
  assert.equal(looksLikeQuestion('הדלק את הפלטה מחר ב-7'), false);
});

test('a bare digit is a menu choice, not a stray yes/no; words still are', async () => {
  const { isBareDigit, strayConfirmWord, confirmWord } = await import('../src/whatsapp/parse.js');
  assert.equal(isBareDigit('1'), true);
  assert.equal(isBareDigit(' 12 '), true);
  assert.equal(isBareDigit('123'), true); // IVR codes run to three digits (1–999)
  assert.equal(isBareDigit('*'), true);      // the way back when a channel owns 9
  assert.equal(isBareDigit('1234'), false);
  assert.equal(strayConfirmWord('1'), null);   // the menu under the last result wants this
  assert.equal(strayConfirmWord('2'), null);
  assert.equal(strayConfirmWord('כן'), 'yes');  // a word with nothing pending → "expired"
  assert.equal(strayConfirmWord('ביטול'), 'no');
  assert.equal(strayConfirmWord(null), null);
  assert.equal(confirmWord('1'), 'yes');        // inside a live confirmation 1 / 2 still count
  assert.equal(confirmWord('2'), 'no');
});

test('extractInbound: a voice note carries its media id for transcription; a text message shape is unchanged', () => {
  const p = payload([
    { id: 'wamid.9', from: '972501234567', type: 'audio', audio: { id: 'media-1', mime_type: 'audio/ogg; codecs=opus', voice: true } },
    { id: 'wamid.10', from: '972501234567', type: 'text', text: { body: 'שלום' } },
  ]);
  const out = extractInbound(p);
  assert.equal(out[0].text, null);
  assert.deepEqual(out[0].media, { id: 'media-1', mime: 'audio/ogg; codecs=opus', voice: true });
  assert.equal('media' in out[1], false);
});

test('transcribeVoice: off without a key; with one it posts the note as a Whisper-style multipart and returns the text', async () => {
  const { env } = await import('../src/config/env.js');
  const { transcribeVoice, sttEnabled } = await import('../src/whatsapp/stt.js');
  const saved = { ...env.stt };
  try {
    env.stt.apiKey = '';
    assert.equal(sttEnabled(), false);
    assert.equal(await transcribeVoice({ buffer: Buffer.from('x'), mime: 'audio/ogg' }), null);

    Object.assign(env.stt, { apiKey: 'k', url: 'https://stt.example/v1/audio/transcriptions', model: 'whisper-1', language: 'he', timeoutMs: 5000 });
    let seen = null;
    const fetchImpl = async (url, init) => {
      const file = init.body.get('file');
      seen = { url, auth: init.headers.Authorization, model: init.body.get('model'), language: init.body.get('language'), name: file.name, type: file.type, size: file.size };
      return { ok: true, status: 200, json: async () => ({ text: ' כבה את הדוד ' }) };
    };
    const text = await transcribeVoice({ buffer: Buffer.from('ogg-bytes'), mime: 'audio/ogg; codecs=opus', fetchImpl });
    assert.equal(text, 'כבה את הדוד');
    assert.deepEqual(seen, { url: 'https://stt.example/v1/audio/transcriptions', auth: 'Bearer k', model: 'whisper-1', language: 'he', name: 'voice.ogg', type: 'audio/ogg', size: 9 });

    const failing = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'rate limited' } }) });
    await assert.rejects(() => transcribeVoice({ buffer: Buffer.from('x'), mime: 'audio/ogg', fetchImpl: failing }), /rate limited/);
  } finally { Object.assign(env.stt, saved); }
});

test('downloadMedia: refuses by declared size before fetching, cuts a stream that passes the cap, returns the bytes otherwise', async () => {
  const { env } = await import('../src/config/env.js');
  const { downloadMedia } = await import('../src/whatsapp/client.js');
  const savedToken = env.whatsapp.token; env.whatsapp.token = 't';
  try {
    const stream = (parts) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new Uint8Array(p)); c.close(); } });
    const mk = (meta, parts, headers = {}) => {
      const calls = [];
      const fetchImpl = async (url) => {
        calls.push(url);
        if (calls.length === 1) return { ok: true, status: 200, json: async () => meta };
        return { ok: true, status: 200, headers: { get: (k) => headers[k] ?? null }, body: stream(parts) };
      };
      return { fetchImpl, calls };
    };
    // declared too large → metadata only, no second request
    const big = mk({ url: 'https://cdn/x', mime_type: 'audio/ogg', file_size: 10_000 }, [[1, 2, 3]]);
    await assert.rejects(() => downloadMedia('m1', { maxBytes: 5_000, fetchImpl: big.fetchImpl }), /too large/);
    assert.equal(big.calls.length, 1);
    // undeclared size, stream passes the cap mid-way → rejected
    const over = mk({ url: 'https://cdn/x', mime_type: 'audio/ogg' }, [[1, 2, 3], [4, 5, 6], [7, 8, 9]]);
    await assert.rejects(() => downloadMedia('m2', { maxBytes: 5, fetchImpl: over.fetchImpl }), /too large/);
    // within the cap → the bytes
    const ok = mk({ url: 'https://cdn/x', mime_type: 'audio/ogg; codecs=opus', file_size: 4 }, [[1, 2], [3, 4]]);
    const got = await downloadMedia('m3', { maxBytes: 1_000, fetchImpl: ok.fetchImpl });
    assert.deepEqual([...got.buffer], [1, 2, 3, 4]);
    assert.equal(got.mime, 'audio/ogg; codecs=opus');
    assert.equal(got.bytes, 4);
  } finally { env.whatsapp.token = savedToken; }
});

test('a voice note is claimed (recordInbound) before it is downloaded or transcribed', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/whatsapp/bot.js', import.meta.url), 'utf8');
  const claim = src.indexOf('await recordInbound({ waId: msg.waId, phone, userId,');
  const download = src.indexOf('await downloadMedia(msg.media.id');
  assert.ok(claim > 0 && download > 0 && claim < download, 'recordInbound must come before downloadMedia');
});

test('macsIn: every way a MAC is printed; nothing that is not exactly 12 hex', async () => {
  const { macsIn } = await import('../src/whatsapp/parse.js');
  assert.deepEqual(macsIn('{"codes": ["80:F3:DA:C7:DE:EC"]}'), ['80f3dac7deec']);
  assert.deepEqual(macsIn('MAC 80-F3-DA-C7-DE-EC and id shellypro4pm-80f3dac7deec'), ['80f3dac7deec']); // same unit twice → once
  assert.deepEqual(macsIn('80F3DAC7DEEC, 80F3DAC8DCA8'), ['80f3dac7deec', '80f3dac8dca8']);
  assert.deepEqual(macsIn('{"codes": []}'), []);
  assert.deepEqual(macsIn('serial 80F3DAC7DEEC12 / 80F3DAC7DEE'), []); // 14 and 11 characters
  assert.deepEqual(macsIn('00:00:00:00:00:00'), []);
  assert.deepEqual(macsIn('MAC:80:F3:DA:C7:DE:EC'), ['80f3dac7deec']); // not "AC:80:F3:…"
  assert.deepEqual(macsIn('MAC 80-F3-DA-C7-DE-EC'), ['80f3dac7deec']);
  assert.deepEqual(macsIn('EUI 80:F3:DA:C7:DE:EC:12:34'), []); // 8 pairs is not a MAC
  assert.deepEqual(macsIn(null), []);
});

test('extractInbound: a photo carries its media id, and its caption as the text', () => {
  const payload = (image) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [{ id: 'wamid.P', from: '972501234567', type: 'image', image }] } }] }] });
  const [withCaption] = extractInbound(payload({ id: 'M1', mime_type: 'image/jpeg', caption: ' תשייך ליוסי לוי ' }));
  assert.deepEqual(withCaption.media, { id: 'M1', mime: 'image/jpeg', image: true });
  assert.equal(withCaption.text, 'תשייך ליוסי לוי');
  const [bare] = extractInbound(payload({ id: 'M2', mime_type: 'image/jpeg' }));
  assert.equal(bare.text, null);
  assert.equal(bare.media.image, true);
});

// ── supplier invoices handed in on WhatsApp ──
const { invoiceMedia, invoiceReply } = await import('../src/whatsapp/parse.js');

test('extractInbound: a document keeps its media id, type, file name and caption', () => {
  const body = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { contacts: [], messages: [
    { id: 'wamid.D1', from: '972500000000', type: 'document', timestamp: '1', document: { id: 'MEDIA9', mime_type: 'application/pdf', filename: 'bezeq-12.pdf', caption: ' דצמבר ' } },
  ] } }] }] };
  const [m] = extractInbound(body);
  assert.deepEqual(m.media, { id: 'MEDIA9', mime: 'application/pdf', document: true, filename: 'bezeq-12.pdf' });
  assert.equal(m.text, 'דצמבר');
});

test('invoiceMedia: a file always is an invoice; a photo only when its caption says so', () => {
  assert.equal(invoiceMedia({ media: { id: '1', document: true } }), 'document');
  assert.equal(invoiceMedia({ media: { id: '1', image: true }, text: 'חשבונית מבזק' }), 'image');
  assert.equal(invoiceMedia({ media: { id: '1', image: true }, text: 'קבלה' }), 'image');
  assert.equal(invoiceMedia({ media: { id: '1', image: true }, text: null }), null); // a device label → MAC reading
  assert.equal(invoiceMedia({ media: { id: '1', image: true }, text: 'תרשום את המכשיר הזה' }), null);
  assert.equal(invoiceMedia({ media: { id: '1', voice: true } }), null);
  assert.equal(invoiceMedia({ text: 'חשבונית' }), null); // words alone are just a message
});

test('invoiceReply: what was read, any warning, and where to approve it', () => {
  const t = invoiceReply({ ai_status: 'read', supplier_name: 'בזק', invoice_number: '991', invoice_date: '2026-12-01', amount: '118.00', vat: '18.00', category: 'תקשורת וטלפון', ai_note: null }, 'https://x/admin/supplier-invoices');
  assert.match(t, /ממתינה לאישור/);
  assert.match(t, /ספק: בזק/);
  assert.match(t, /₪118\.00 \(מתוכו מע״מ ₪18\.00\)/);
  assert.match(t, /https:\/\/x\/admin\/supplier-invoices$/);
  const f = invoiceReply({ ai_status: 'failed', ai_note: 'הקריאה האוטומטית נכשלה' }, 'u');
  assert.match(f, /לא הצלחתי לקרוא/);
  assert.match(f, /⚠️ הקריאה האוטומטית נכשלה/);
});

test('a supplier invoice on WhatsApp is stored only in admin mode, and a document is never sent to speech-to-text', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/whatsapp/bot.js', import.meta.url), 'utf8');
  assert.match(src, /const asInvoice = admin \? invoiceMedia\(msg\) : null;/);
  assert.match(src, /if \(session\.state !== 'ADMIN'\) \{/);
  assert.match(src, /const id = approve\.id;\n  if \(!id\) return false;/); // a bare "אשר" never approves an invoice
  assert.match(src, /!msg\.media\.image && !msg\.media\.document && sttEnabled\(\)/);
});

test('invoiceApproveCommand: "אשר", with a number, with how it was paid — and nothing else', async () => {
  const { invoiceApproveCommand } = await import('../src/whatsapp/parse.js');
  assert.deepEqual(invoiceApproveCommand('אשר'), { id: null, method: null });
  assert.deepEqual(invoiceApproveCommand(' אשר 12 '), { id: 12, method: null });
  assert.deepEqual(invoiceApproveCommand('אשר חשבונית 12 העברה'), { id: 12, method: 'transfer' });
  assert.deepEqual(invoiceApproveCommand('אשר 7 שולם במזומן'), { id: 7, method: 'cash' });
  assert.deepEqual(invoiceApproveCommand("לאשר את החשבונית 3 צ'ק"), { id: 3, method: 'check' });
  assert.deepEqual(invoiceApproveCommand('אשר אשראי'), { id: null, method: 'credit' });
  assert.equal(invoiceApproveCommand('אשר את ההזמנה של כהן'), null); // the secretary's, not ours
  assert.equal(invoiceApproveCommand('תאשר לי את הליד'), null);
  assert.equal(invoiceApproveCommand('מה מאושר?'), null);
  assert.equal(invoiceApproveCommand(''), null);
});
