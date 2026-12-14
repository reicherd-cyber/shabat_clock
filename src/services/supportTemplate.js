// The WhatsApp template behind the support notices (services/supportNotify.js):
// its definition as it is submitted to Meta (scripts/wa-template.mjs), and the
// values that fill it for one ticket. The two must agree — three body variables,
// in this order — which is why they live in one file.
//
// Meta's rules for a variable's value: no line breaks, no tabs, no run of more
// than four spaces, and never empty.
export const SUPPORT_TEMPLATE = {
  name: 'zimna_support_alert',
  language: 'he',
  category: 'UTILITY',
  components: [
    {
      type: 'BODY',
      text: 'עדכון ממוקד התמיכה של זימנא: {{1}}\nמאת: {{2}}\nתוכן: {{3}}\n\nלמענה אפשר להשיב להודעה זו.',
      example: { body_text: [['פנייה חדשה מספר 41 מוואטסאפ', 'משה כהן 0521234567', 'המכשיר לא מגיב מאתמול בערב']] },
    },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'לתיבת הפניות', url: 'https://kosher-teltech.com/admin/support' }] },
  ],
};

const SOURCE_HE = { web: 'מהאתר', phone: 'מהטלפון', whatsapp: 'מוואטסאפ' };
// One value, as Meta accepts it. Pure.
export const templateValue = (v, max) => {
  const s = String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return (s.length > max ? `${s.slice(0, max - 1)}…` : s) || '—';
};
// The three values for one ticket (`reply` = the customer's new reply on it). Pure.
export function templateParams(t, { reply = null } = {}) {
  const what = reply != null
    ? `תשובה מהלקוח בפנייה מספר ${t.id}`
    : `${t.voicemail_hangup ? 'שיחה שנותקה' : 'פנייה חדשה'} מספר ${t.id} ${SOURCE_HE[t.source] || ''}`;
  const who = [t.user_name, t.phone].filter(Boolean).join(' ') || 'מספר חסוי';
  return [templateValue(what, 80), templateValue(who, 80), templateValue(reply != null ? reply : t.body, 400)];
}
