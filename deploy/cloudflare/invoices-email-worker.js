// Cloudflare Email Worker: hands every message sent to the invoices address of the
// domain to Zimna, which stores its attachments as supplier-invoice drafts
// (src/services/supplierInvoiceEmail.js).
//
// Setup in Cloudflare (once):
//   1. Workers & Pages → create a Worker (e.g. "zimna-invoices-in") with this code.
//   2. Its Settings → Variables and Secrets:
//        ZIMNA_URL     (text)    https://zimna.co.il/api/v1/inbound/supplier-email
//        ZIMNA_SECRET  (secret)  the same value as SUPPLIER_EMAIL_SECRET in the server's .env
//   3. Email Routing → Routing rules → invoices@<domain> → Send to a Worker → this Worker.
//
// A message Zimna does not accept (unknown sender, server down) is rejected, so the
// sender's mail system tells them it did not arrive — nothing disappears silently.
export default {
  async email(message, env) {
    if (!env.ZIMNA_URL || !env.ZIMNA_SECRET) { message.setReject('Not configured'); return; }
    if (message.rawSize > 24 * 1024 * 1024) { message.setReject('Message too large (24MB)'); return; }
    const raw = await new Response(message.raw).arrayBuffer();
    let res;
    try {
      res = await fetch(env.ZIMNA_URL, {
        method: 'POST',
        headers: { 'content-type': 'message/rfc822', 'x-zimna-secret': env.ZIMNA_SECRET, 'x-envelope-from': message.from || '' },
        body: raw,
      });
    } catch (e) {
      message.setReject('Temporary failure, please send again');
      return;
    }
    if (res.status === 403) { message.setReject('This address accepts invoices from the office only'); return; }
    if (!res.ok) message.setReject('Temporary failure, please send again');
  },
};
