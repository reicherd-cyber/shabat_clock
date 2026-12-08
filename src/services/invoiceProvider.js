// Which system issues the customer documents (tax invoice-receipt, proforma):
//   'cardcom' — Cardcom's documents module (the original setup)
//   'rivhit'  — Rivhit Online, the accounting software the books are kept in; Cardcom
//               then only charges cards and Rivhit issues every document, so sales
//               land in the books by themselves.
// Per server, from the environment (INVOICE_PROVIDER); anything else means cardcom.
// Its own tiny module so cardcom.js and rivhit.js can both ask without importing each other.
export function invoiceProvider(env = process.env) {
  return String(env.INVOICE_PROVIDER || '').trim().toLowerCase() === 'rivhit' ? 'rivhit' : 'cardcom';
}
export const PROVIDER_HE = { cardcom: 'קארדקום', rivhit: 'ריווחית' };
