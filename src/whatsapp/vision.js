// Reading a device's MAC off a photo the admin sends on WhatsApp (the label on a
// Shelly, its box, or a screen showing its id). One model call per photo. The model
// only transcribes; what counts as a MAC is decided here (macsIn — exactly 12 hex
// characters), and nothing is registered from it without the secretary's read-back
// and the admin's yes.
import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env.js';
import { macsIn } from './parse.js';

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const PROMPT = `In this photo there may be a network device (for example a Shelly relay), its label, its box, or a screen showing its details.
Copy out every MAC address or device id you can read, character by character, exactly as printed. A MAC is 12 hexadecimal characters (0-9, A-F), sometimes written in pairs with ":" or "-", sometimes as the end of an id such as "shellypro4pm-80f3dac7deec".
Do not guess characters you cannot read clearly: leave such a code out.
Answer with JSON only: {"codes": ["..."]} — an empty list when none is readable.`;

// → { macs: ['80f3dac7deec', …], usage, model }. Throws on an unsupported image or a failed call.
export async function readMacFromImage({ buffer, mime }) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.has(type)) throw Object.assign(new Error(`unsupported image type ${type}`), { code: 'IMAGE_TYPE' });
  if (!env.anthropic.apiKey) throw new Error('ANTHROPIC_API_KEY missing');
  const client = new Anthropic({ apiKey: env.anthropic.apiKey });
  const model = env.anthropic.model;
  const resp = await client.messages.create({
    model, max_tokens: 300,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: type, data: buffer.toString('base64') } },
      { type: 'text', text: PROMPT },
    ] }],
  });
  const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { macs: macsIn(text), usage: resp.usage, model };
}
