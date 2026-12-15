import 'dotenv/config';
import { readFileSync } from 'node:fs';

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var ${name}`);
  return v;
}

function parseDatabaseUrl(url) {
  const u = new URL(url);
  const out = {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
  };
  // Managed MySQL (e.g. DigitalOcean) requires TLS — ?ssl={"rejectUnauthorized":true}
  // in DATABASE_URL. The cluster CA (downloaded from the DO panel) pins the real CA
  // so the connection is genuinely verified rather than merely encrypted:
  //   DB_CA_CERT_FILE=/path/to/ca-certificate.crt  (preferred on servers)
  //   DB_CA_CERT=<PEM content>                     (e.g. injected as a CI secret)
  const ssl = u.searchParams.get('ssl');
  if (ssl) {
    const opts = JSON.parse(ssl);
    if (process.env.DB_CA_CERT_FILE) opts.ca = readFileSync(process.env.DB_CA_CERT_FILE, 'utf8');
    else if (process.env.DB_CA_CERT) opts.ca = process.env.DB_CA_CERT;
    out.ssl = opts;
  }
  return out;
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3001),
  db: parseDatabaseUrl(required('DATABASE_URL')),
  ivrToken: required('IVR_TOKEN'),
  // Production only: calls from the phones listed in setting ivr.dev_forward_phones
  // are proxied to this dev/staging server (origin, e.g. https://dev.example.com —
  // /ivr/<token> is appended; a full URL containing /ivr is used as-is). Empty =
  // no forwarding. The dev server leaves it empty (see router.js loop guard).
  // The same phones' WhatsApp messages are forwarded too (whatsapp/router.js).
  ivrDevForwardUrl: process.env.IVR_DEV_FORWARD_URL || '',
  // Links in alert emails (monitor/guardian.js: unlock / revert).
  publicUrl: process.env.PUBLIC_URL || 'https://kosher-teltech.com',
  // Supplier invoices by email: the secret the Cloudflare Email Worker presents
  // (api/routes/internal.js). Empty = the endpoint does not exist.
  supplierEmail: { secret: (process.env.SUPPLIER_EMAIL_SECRET || '').trim() },
  mqtt: {
    url: process.env.MQTT_URL || 'mqtt://localhost:1883',
    username: process.env.MQTT_SERVER_USER || '',
    password: process.env.MQTT_SERVER_PASS || '',
  },
  jwtSecret: required('JWT_SECRET'),
  otpYemot: {
    // Prefer an API-key token (OTP_YEMOT_TOKEN); fall back to legacy user:pass.
    token: process.env.OTP_YEMOT_TOKEN || '',
    user: process.env.OTP_YEMOT_USER || '',
    pass: process.env.OTP_YEMOT_PASS || '',
    callerId: process.env.OTP_YEMOT_CALLER_ID || '',
    // Campaign template for spoken OTP calls (RunCampaign). RunTzintuk is a
    // missed-call ping and never reliably speaks — verified 2026-07-22.
    templateId: process.env.OTP_YEMOT_TEMPLATE_ID || '70847',
  },
  // Caller-ID the customer sees on a "call back from the system" bridge call
  // (services/outboundCall.js). Empty → falls back to the OTP line above.
  callbackCallerId: process.env.CALLBACK_CALLER_ID || '',
  // Optional SIP softphone for the agent leg of a call-back (Yemot CreateBridgeCall
  // DialSipExtension). When `extension` is set the system rings that SIP extension
  // (e.g. MicroSIP on the admin's computer) instead of a mobile; empty = mobile mode.
  callbackSip: {
    extension: process.env.CALLBACK_SIP_EXTENSION || '', // the SIP account number (1–6)
    account: process.env.CALLBACK_SIP_ACCOUNT || '', // AccountNumber, blank = main account
  },
  mosquittoPasswdFile: process.env.MOSQUITTO_PASSWD_FILE || '',
  // Remote-Shelly onboarding: the public broker devices dial into + the broker files
  // the app manages for per-device credentials. Empty host = onboarding unavailable.
  deviceBroker: {
    host: process.env.DEVICE_MQTT_HOST || '',
    port: Number(process.env.DEVICE_MQTT_PORT || 8883),
    caFile: process.env.DEVICE_CA_FILE || '',
    aclFile: process.env.MOSQUITTO_ACL_FILE || '',
    reloadCmd: process.env.MOSQUITTO_RELOAD_CMD || '',
  },
  // "Sign in with Google" for the admin panel; empty = the button is hidden.
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  // Google Play review account: this email (the account's primary address) signs
  // in with the fixed code below via /auth/review-login — the site is otherwise
  // Google-only. Both vars must be set for the bypass to exist.
  review: {
    email: process.env.REVIEW_EMAIL || '',
    otp: process.env.REVIEW_OTP_CODE || '',
  },
  // Emergency escape hatch: ADMIN_PASSWORD_LOGIN=1 re-enables the email+password
  // admin login if Google sign-in is ever unavailable. Off by default — Google only.
  adminPasswordLogin: process.env.ADMIN_PASSWORD_LOGIN === '1',
  // The WhatsApp secretary's access to ONE superadmin's own mailbox (services/secretaryPersonal.js):
  // IMAP to read, SMTP to send as that person. Empty = not connected (the secretary
  // then sends from the Zimna address only and cannot read mail). For Gmail: an app
  // password, never the account password. SECRETARY_MAIL_OWNER = the admin login email
  // that may use it (default: the mailbox address itself).
  secretaryMail: {
    imapHost: process.env.SECRETARY_MAIL_IMAP_HOST || '',
    imapPort: Number(process.env.SECRETARY_MAIL_IMAP_PORT || 993),
    smtpHost: process.env.SECRETARY_MAIL_SMTP_HOST || (process.env.SECRETARY_MAIL_IMAP_HOST || '').replace(/^imap\./, 'smtp.'),
    smtpPort: Number(process.env.SECRETARY_MAIL_SMTP_PORT || 465),
    user: process.env.SECRETARY_MAIL_USER || '',
    pass: process.env.SECRETARY_MAIL_PASS || '',
    owner: process.env.SECRETARY_MAIL_OWNER || '',
    fromName: process.env.SECRETARY_MAIL_FROM_NAME || '',
    // The provider-run web search for the secretary. OFF unless SECRETARY_WEB_SEARCH=1:
    // the WhatsApp secretary is for Zimna's own work (owner's decision 2026-12-14 —
    // every message paid for the search tool's 5,600 tokens, and a searched one ~₪2).
    webSearch: process.env.SECRETARY_WEB_SEARCH === '1',
    // Rarely used tools are found on demand instead of being sent with every message
    // (services/secretary.js requestTools); '0' sends them all, as before.
    toolSearch: process.env.SECRETARY_TOOL_SEARCH !== '0',
    // The shortcut base (services/secretaryShortcuts.js): a repeated question is
    // answered from its remembered plan, phrased by this small model. '0' switches it off.
    shortcuts: process.env.SECRETARY_SHORTCUTS !== '0',
    shortcutModel: process.env.SECRETARY_SHORTCUT_MODEL || 'claude-haiku-5-5',
  },
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'שעון שבת <no-reply@shabat-clock.local>',
  },
  // Natural-language command interpreter (Anthropic). Empty key = feature disabled
  // (the "speak to the system" box is hidden). ANTHROPIC_API_KEY is read by the SDK.
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY || '',
    model: process.env.ANTHROPIC_MODEL || 'claude-opus-4-8',
    // The menu's free-text router (services/menuRouter.js): a small model is
    // enough to pick a menu target from a typed sentence.
    routerModel: process.env.ROUTER_MODEL || 'claude-haiku-5-5',
    // The support answer-bot (site help + WhatsApp questions) may run on a
    // cheaper model than the voice-command interpreter: it answers from a fixed
    // knowledge base, not from garbled speech. Defaults to the main model.
    supportModel: process.env.SUPPORT_MODEL || process.env.ANTHROPIC_MODEL || 'claude-opus-4-8',
    // Admin API key (sk-ant-admin01-…) for the org cost report — a DIFFERENT
    // key type than apiKey; created in the Anthropic Console under Admin keys.
    // Empty = the live-spend tile in the admin panel shows a setup hint.
    adminKey: process.env.ANTHROPIC_ADMIN_KEY || '',
  },

  // ElevenLabs TTS for the phone assistant's spoken answers (services/tts.js).
  // Empty key = off (the IVR falls back to Yemot's own TTS). Voice/model/price are
  // editable settings (ivr.tts_*), the secret key stays in the env.
  elevenLabs: {
    apiKey: process.env.ELEVENLABS_API_KEY || '',
    voiceId: process.env.ELEVENLABS_VOICE_ID || '', // a settings override (ivr.tts_voice_id) wins
  },

  // Recordings page "publish to production" pressed on the dev server. Dev and
  // production have separate databases, so dev cannot write production's settings
  // itself: it asks the production server to do the publish (services/ivrAudio.js,
  // POST /api/v1/internal/recordings/publish). The SAME secret goes in both .env
  // files; the URL only in dev's (e.g. http://127.0.0.1:3001). Empty = a publish
  // from dev is refused with a clear message instead of half-happening.
  recordingsPublish: {
    url: (process.env.RECORDINGS_PUBLISH_URL || '').replace(/\/+$/, ''),
    secret: process.env.RECORDINGS_PUBLISH_SECRET || '',
  },

  // WhatsApp bot on the business number (Meta Cloud API). Empty token = outbound
  // messages are logged to the console instead of sent (dev). appSecret signs
  // every webhook body; verifyToken is the string pasted into the Meta app's
  // webhook form. See deploy/WHATSAPP-SETUP.md.
  whatsapp: {
    token: process.env.WHATSAPP_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
  },
  // Speech-to-text for WhatsApp voice notes (whatsapp/stt.js): any Whisper-style
  // endpoint (OpenAI /v1/audio/transcriptions by default; Groq is the same shape).
  // No key = voice notes are declined with "text only", as before.
  stt: {
    url: process.env.STT_URL || 'https://api.openai.com/v1/audio/transcriptions',
    apiKey: process.env.STT_API_KEY || '',
    model: process.env.STT_MODEL || 'whisper-1',
    language: process.env.STT_LANGUAGE || 'he',
    timeoutMs: Number(process.env.STT_TIMEOUT_MS || 30_000),
    maxBytes: Number(process.env.STT_MAX_BYTES || 5 * 1024 * 1024),
  },
};
