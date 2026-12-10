// The details a customer gives when ordering from their panel: who the invoice is
// made out to, how to reach them and where the device goes. Stored as a snapshot on
// the order (crm_orders.billing, JSON) — the invoice of THAT order is issued to these
// details even if the sales card says something else. Pure functions.
import { normalizePhone, isValidIsraeliPhone } from './phone.js';

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Validates what the form sent → { billing } (clean) or { fields } (Hebrew message per bad field).
export function cleanBilling(input) {
  const b = input && typeof input === 'object' ? input : {};
  const out = {
    name: text(b.name, 50),
    tax_id: String(b.tax_id ?? '').replace(/\D/g, '').slice(0, 9),
    phone: normalizePhone(String(b.phone ?? '')) || '',
    email: text(b.email, 100).toLowerCase(),
    city: text(b.city, 50),
    street: text(b.street, 40),
    house: text(b.house, 10),
    apt: text(b.apt, 10),
    notes: String(b.notes ?? '').trim().slice(0, 500),
  };
  const fields = {};
  if (out.name.length < 2) fields.name = 'שם מלא לחשבונית';
  if (String(b.tax_id ?? '').trim() && !/^\d{8,9}$/.test(out.tax_id)) fields.tax_id = 'ת.ז. / ח.פ. — 9 ספרות';
  if (!isValidIsraeliPhone(out.phone)) fields.phone = 'מספר טלפון תקין';
  if (!EMAIL.test(out.email)) fields.email = 'כתובת אימייל תקינה';
  if (out.city.length < 2) fields.city = 'עיר';
  if (out.street.length < 2) fields.street = 'רחוב';
  if (!out.house) fields.house = 'מספר בית';
  return Object.keys(fields).length ? { fields } : { billing: out };
}

export function parseBilling(json) {
  try { const b = json ? JSON.parse(json) : null; return b && typeof b === 'object' ? b : null; } catch { return null; }
}

// "רחוב 12, דירה 3"
export const addressLine = (b) => (b?.street ? `${b.street} ${b.house || ''}`.trim() + (b.apt ? `, דירה ${b.apt}` : '') : '');

// The party an order's invoice is issued to: the order's own billing details over
// the sales card (an order the office wrote has none → the card as it is).
const sameName = (a, b) => { const n = (s) => String(s || '').replace(/\s+/g, ' ').trim(); return Boolean(n(a)) && n(a) === n(b); };
export function invoiceParty(lead, billing) {
  if (!billing) return lead;
  return {
    ...lead,
    name: billing.name || lead?.name,
    email: billing.email || lead?.email,
    phone: billing.phone || lead?.phone,
    city: billing.city || lead?.city,
    // The order's own answer, also when it is "none": a customer who asked for the
    // invoice under another name and left the ID empty must not get the sales card's
    // ID (an old company's ח.פ. on a private person's invoice). Only a snapshot from
    // before the field existed falls back to the card.
    // The card's ID does carry over when the order is under the card's own name (a
    // business whose ח.פ. the office recorded, ordering on the site without retyping it).
    tax_id: billing.tax_id || (!Object.hasOwn(billing, 'tax_id') || sameName(billing.name, lead?.name) ? lead?.tax_id : null) || null,
    address: addressLine(billing),
  };
}
