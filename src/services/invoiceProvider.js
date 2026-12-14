// Which system issues the customer documents (tax invoice-receipt, proforma):
//   'cardcom' — Cardcom's documents module (the original setup, and the default)
//   'sumit'   — SUMIT, the system the company's invoices and books are kept in;
//               Cardcom then only charges cards and Sumit issues every document, so
//               sales land in the books by themselves.
// Per server, from the environment (INVOICE_PROVIDER); anything else means cardcom.
// Its own tiny module so cardcom.js and invoicing.js can both ask without importing
// each other.
//
// (Rivhit Online was tried here in 12.2026 and suspended before it issued a single
// real document; its code was removed when the company moved to Sumit. What its
// review found is built into the Sumit path — see services/invoicing.js.)
export function invoiceProvider(env = process.env) {
  return String(env.INVOICE_PROVIDER || '').trim().toLowerCase() === 'sumit' ? 'sumit' : 'cardcom';
}
export const PROVIDER_HE = { cardcom: 'קארדקום', sumit: 'סאמיט' };
