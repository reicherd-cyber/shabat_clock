// Which system issues the customer documents (tax invoice-receipt, proforma):
//   'cardcom' — Cardcom's documents module (the original setup)
//   'rivhit'  — Rivhit Online, the accounting software the books are kept in; Cardcom
//               then only charges cards and Rivhit issues every document, so sales
//               land in the books by themselves.
// Per server, from the environment (INVOICE_PROVIDER); anything else means cardcom.
// Its own tiny module so cardcom.js and rivhit.js can both ask without importing each other.
//
// SUSPENDED (owner's decision, 2026-12-10): the Rivhit path is switched off on every
// server — INVOICE_PROVIDER is ignored and all documents are issued by Cardcom — until
// the open review findings are fixed and checked against a real Rivhit account:
//   1. provider=rivhit with no usable token → a card is charged with no invoice and no alert;
//   2. an invoice whose answer timed out can never be completed (Rivhit refuses the retry
//      as already processed, and the document is not looked up);
//   3. a customer already known to Rivhit may get the invoice under their OLD name / ח.פ.
//      instead of the order's own billing details;
//   4. a document type returned by Cardcom on a charge-only payment would skip the invoice;
//   5. a failure before anything is sent to Rivhit leaves the payment marked "may exist";
//   6. a card payment made on a TEST-mode Cardcom terminal would still get a REAL Rivhit
//      invoice when the Rivhit token is the company's own (issueCardDocument never looks
//      at the transaction's mode);
//   7. settle() waits for the Rivhit invoice (lock wait + provider call, up to ~55 s)
//      before answering the Cardcom webhook and the customer's return page — issue it
//      after answering instead.
// The code (services/rivhit.js, invoicing.js) stays in place; to bring it back, fix the
// above and set RIVHIT_SUSPENDED to false.
export const RIVHIT_SUSPENDED = true;

// `suspended` is a parameter only so the tests can exercise the choice itself.
export function invoiceProvider(env = process.env, suspended = RIVHIT_SUSPENDED) {
  if (suspended) return 'cardcom';
  return String(env.INVOICE_PROVIDER || '').trim().toLowerCase() === 'rivhit' ? 'rivhit' : 'cardcom';
}
export const PROVIDER_HE = { cardcom: 'קארדקום', rivhit: 'ריווחית' };
