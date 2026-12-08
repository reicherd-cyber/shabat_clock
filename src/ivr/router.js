// §4 IVR webhook — single GET /ivr endpoint; the state machine per §4.1.
// Yemot is just the voice front-end; this IS the IVR logic.
import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { normalizePhone, parsePhoneList } from '../services/phone.js';
import { findUserByPhone, verifyPin } from '../services/users.js';
import { isLockedOut, recordFailure } from '../services/authFailures.js';
import { pendingPhoneAddCode } from '../services/otp.js';
import { ensureContact } from '../services/contacts.js';
import { enabledRelaysForUser } from '../services/relays.js';
import { sendImmediateCommand } from '../services/commands.js';
import { createSchedule, updateSchedule, deleteSchedule, deletePlan, setPlanEnabled, listSchedules, describePlansHe, validateScheduleRules } from '../services/schedules.js';
import { logAction } from '../services/audit.js';
import { speakable } from '../services/ivrCode.js';
import { startCall, setCallUser, appendPath, finishCall } from '../services/callLogs.js';
import { query } from '../db/pool.js';
import { getText, getSetting } from '../services/settings.js';
import { getSession, createSession, endSession } from './session.js';
import { ask, askVoice, askRecord, say, sayAndHangup, transfer } from './responses.js';
import { spokenText, spokenOption, speech } from './speech.js';
import { voicemailFolder, voicemailFileName, createPhoneTicket, fetchVoicemailInBackground } from '../services/voicemail.js';
import { DAY_NAMES_HE } from '../config/constants.js';
import { interpretCommand } from '../services/nlu.js';
import { answerSupportQuestion } from '../services/support.js';
import { runNluActions, ymdForDay } from '../services/nluExec.js';
import { shiftDate } from '../services/time.js';
import { step as menuStep, choiceOptions } from '../services/serviceMenu.js';
import { phoneAllowed } from '../services/rollout.js';
import { currentOnCall } from '../services/emergencyOnCall.js';
import { writeEmergencyRouting, EMERGENCY_EXT_KEY } from '../services/yemotRouting.js';
import { ttsToYemot } from '../services/tts.js';
import { sendEmail } from '../services/email.js';

function nextYmd(ymd) {
  const [y, mo, d] = ymd.split('-').map(Number);
  const t = shiftDate({ y, mo, d }, 1);
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.y}-${pad(t.mo)}-${pad(t.d)}`;
}

// Confirmation readback for voice commands, composed from neural-voice fragments
// with only the user data (relay name, HH:MM) as TTS — same juxtaposition trick
// as the status readout. Falls back to full TTS when recordings are absent.
async function nluConfirmItems(actions) {
  const items = [];
  for (const a of actions) {
    // Schedule create/delete have free-form summaries — read them as TTS; the
    // recorded-fragment juxtaposition below only fits the fixed on/off verbs.
    if (a.kind === 'recurring' || a.kind === 'delete_schedule' || a.kind === 'plan_toggle') {
      items.push({ t: `${a.summary},` });
      continue;
    }
    const verbKey = a.kind === 'timed' && a.time
      ? (a.action === 'on' ? 'ivr.nlu_on_at' : 'ivr.nlu_off_at')
      : (a.action === 'on' ? 'ivr.nlu_on_now' : 'ivr.nlu_off_now');
    const verbFallback = a.kind === 'timed' && a.time
      ? (a.action === 'on' ? 'הדלקה של' : 'כיבוי של')
      : (a.action === 'on' ? 'הדלקה מיידית של' : 'כיבוי מיידי של');
    items.push(...await speak(verbKey, {}, verbFallback));
    items.push({ t: `${a.relay_name},` });
    if (a.kind === 'timed' && a.time) {
      items.push(...await speak(a.day === 'tomorrow' ? 'ivr.nlu_tomorrow_at' : 'ivr.nlu_today_at', {},
        a.day === 'tomorrow' ? 'מחר בשעה' : 'היום בשעה'));
      items.push({ t: `${a.time},` });
    }
  }
  items.push(...await speak('ivr.nlu_confirm', {}, 'להקיש 1 לאישור, 2 לביטול'));
  return items;
}

// Interpret an order's text. Answered inline when the model is quick (the usual
// ~3s); past 20s a spoken ack goes out so the caller knows we're still working,
// and the result is delivered on Yemot's poll-back (NLU_WAIT). Shared by the
// main menu's voice order and the tree's 7 פקודה חופשית.
async function nluInterpret(session, text, { prevText = null } = {}) {
  session.data.nluSpoken = text;
  const pending = interpretCommand({ userId: session.userId, text, phone: session.phone, prevText, source: 'phone' })
    .then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));
  let ackTimer;
  const first = await Promise.race([
    pending,
    new Promise((resolve) => { ackTimer = setTimeout(resolve, 20_000, null); }),
  ]);
  clearTimeout(ackTimer);
  if (first === null) {
    session.data.nluPromise = pending;
    session.state = 'NLU_WAIT';
    return say(await speak('ivr.nlu_thinking', {}, 'קיבלתי, מעבד את הבקשה'));
  }
  return nluDeliver(session, first);
}

// The service assistant's spoken answer (שירות → 1): the model writes it, then the
// premium voice renders it to a clip — about ten seconds for a fresh answer, and a
// long one has taken 25s. The caller is never left on a silent line: the moment the
// question is in they hear "בודק" (recordings key svc_checking), and the answer is
// delivered on Yemot's poll-back (SVC_WAIT). An answer that is ready at once (a
// fixed reply, a repeated question whose clip exists) skips the "בודק". If the
// answer still isn't ready SVC_ACK_MS into the poll-back, "קיבלתי, מעבד את הבקשה"
// plays and the line polls again.
const SVC_INSTANT_MS = 700;
const SVC_ACK_MS = 15_000;
const SVC_MAX_WAITS = 1; // "still working" messages before giving up → leave a message
const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, null); })])
    .finally(() => clearTimeout(timer));
};
async function svcAssist(session, spoken) {
  const pending = (async () => {
    const a = await answerSupportQuestion({ userId: session.userId, text: spoken, source: 'phone', phone: session.phone });
    if (!a?.can_answer || !a.answer) return { answerText: null };
    const answerText = String(a.answer).slice(0, 900);
    // The caller hung up while the model was writing — no one to render a clip for.
    if (getSession(session.callId) !== session) return { answerText: null };
    // Premium TTS when enabled (ivr.tts_provider), else null → Yemot's own TTS reads the text.
    const clip = await ttsToYemot(answerText, { userId: session.userId, phone: session.phone, source: 'phone' });
    return { answerText, clip };
  })().then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, e }));
  const first = await within(pending, SVC_INSTANT_MS);
  if (first !== null) return svcAssistDeliver(session, first);
  session.data.svcPromise = pending;
  session.data.svcWaits = 0;
  session.state = 'SVC_WAIT';
  return say(await speak('ivr.svc_checking', {}, 'בודק'));
}

// The poll-back after "בודק": deliver the answer, or — still not ready after the
// ack window — say so and poll once more.
async function svcAssistWait(session) {
  const pending = session.data.svcPromise;
  if (!pending) return mainMenu(session);
  const out = await within(pending, SVC_ACK_MS);
  // Hung up while we waited: the hangup step already closed the call — nothing to deliver to.
  if (getSession(session.callId) !== session) return 'ok';
  if (out === null) {
    // One "still working" is patience; after that the caller is offered a message
    // instead of being held on the line for as long as the model takes.
    session.data.svcWaits = (session.data.svcWaits || 0) + 1;
    if (session.data.svcWaits > SVC_MAX_WAITS) {
      session.data.svcPromise = null;
      await appendPath(session.callLogId, 'svc_assist_timeout');
      return serviceLeaveMessage(session, [{ t: 'לא הצלחתי לפתור את זה הפעם.' }]);
    }
    await appendPath(session.callLogId, 'svc_assist_wait');
    return say(await speak('ivr.nlu_thinking', {}, 'קיבלתי, מעבד את הבקשה'));
  }
  session.data.svcPromise = null;
  return svcAssistDeliver(session, out);
}

async function svcAssistDeliver(session, out) {
  if (!out.ok) console.error('IVR service assist error:', out.e?.message);
  // The assistant couldn't help → straight to a message for a callback.
  if (!out.ok || !out.answerText) {
    await appendPath(session.callLogId, 'svc_assist_miss');
    return serviceLeaveMessage(session, [{ t: 'לא הצלחתי לפתור את זה הפעם.' }]);
  }
  await appendPath(session.callLogId, 'svc_assist_hit');
  session.state = 'SVC_HELPED';
  // A clip ref plays as { f }, the fallback as { t }.
  return ask([
    out.clip ? { f: out.clip } : { t: `${out.answerText},` },
    ...await speak('ivr.svc_helped', {}, 'האם זה עזר? אם כן הקישו 1, להשארת הודעה ונחזור אליכם הקישו 2'),
  ]);
}

// Interpretation finished — build the next IVR response: confirmation read, guided
// re-listen, or error. Shared by the fast inline path (model answered within the
// ack window) and the NLU_WAIT poll-back path.
async function nluDeliver(session, out) {
  if (!out.ok) {
    console.error('IVR NLU interpret error:', out.e);
    return mainMenu(session, await speak('ivr.nlu_parse_error', {}, 'אירעה שגיאה בפירוש הבקשה, נסו שוב'));
  }
  const interp = out.r;
  // Budget / kill switch: listening again would only cost speech-to-text units
  // for the same refusal — straight back to the menu with the message.
  if (interp.exhausted) return mainMenu(session, [{ t: interp.clarification }]);
  if (!interp.understood) {
    await appendPath(session.callLogId, 'nlu_fail');
    // Re-listen right away (clarification as the prompt) instead of a main-menu
    // round-trip; after two misses fall back to the menu so nobody loops forever.
    // Keep the garbled transcript — the next attempt is interpreted with both
    // texts, which doubles the phonetic evidence Claude can recover from.
    session.data.nluPrev = session.data.nluSpoken;
    session.data.nluRetries = (session.data.nluRetries || 0) + 1;
    session.state = 'NLU_LISTEN';
    if (session.data.nluRetries <= 2) {
      return askVoice([{ t: interp.clarification }]);
    }
    return mainMenu(session, [{ t: interp.clarification }]);
  }
  session.data.nluActions = interp.actions;
  session.data.nluTz = interp.tz;
  session.state = 'NLU_CONFIRM';
  // Partial understanding: read the "couldn't find X" note before the actions
  // that did parse, so the caller knows what the confirmation does NOT cover.
  const confirmItems = await nluConfirmItems(interp.actions);
  if (interp.clarification) confirmItems.unshift({ t: interp.clarification });
  return ask(confirmItems);
}

// ── מוקד שירות on the phone (phase 5, 2026-10-27): the shared menu tree
//    (services/serviceMenu.js) spoken over the line. Digits drive it like on
//    WhatsApp; a node that asks for words listens (speech-to-text); an order
//    leaf goes through the usual NLU confirmation; 9 / * / 0 return to the
//    IVR's own main menu. Tickets carry source 'phone', actor 'ivr'.
const svcCtx = (session) => ({
  user: { id: session.userId, full_name: session.userName || '' }, phone: session.phone || null, source: 'phone',
  actor: `ivr:${session.userId}`, actorObj: { type: 'ivr', id: session.userId },
  transferAgent: session.agentTransfer === true, // נציג rings a person (rollout list), else a callback ticket
});
// The tree's sentences and option labels are played from the phrase bank
// (recordings, ./speech.js) when they are static, else spoken by Yemot's TTS.
async function svcDeliver(session, r) {
  if (r.action?.kind === 'status') return runStatus(session);
  if (r.action?.kind === 'agent') return agentTransfer(session);
  if (r.action?.kind === 'order_text') {
    // 7 פקודה חופשית spoken into the tree → the same interpret → confirm → run
    // path as the main menu's voice order (nluDeliver re-listens on a miss).
    session.data.nluRetries = 0;
    session.data.nluPrev = null;
    await appendPath(session.callLogId, 'nlu');
    return nluInterpret(session, r.action.text);
  }
  if (r.action) {
    session.data.nluActions = [r.action];
    session.data.nluTz = 'Asia/Jerusalem';
    session.state = 'NLU_CONFIRM';
    return ask(await nluConfirmItems([r.action]));
  }
  const spoken = spokenText(r.text);
  if (r.free) {
    session.data.svc = r.state; session.data.svcPrompt = spoken; session.data.svcRetries = 0; session.state = 'SVC_VOICE';
    return askVoice(spoken, { maxSilence: 3 });
  }
  const opts = choiceOptions(r); // without the way-back entry: * and 0 do that on the line (a channel may own 9)
  if (r.done || !opts.length) return mainMenu(session, spoken);
  session.data.svc = r.state; session.state = 'SVC_MENU';
  // Fixed-width collection (min === max) is the only mode that submitted
  // reliably on real calls (see relayMenu): the width is the longest choice
  // offered (channel lists carry the customer's own IVR codes, 1–3 digits),
  // and shorter choices are spoken with leading zeros ("הקישו 01").
  const width = Math.max(1, ...opts.map((o) => String(o.n).length));
  session.data.svcWidth = width;
  const menuItems = opts.flatMap((o) => spokenOption(o.label, String(o.n).padStart(width, '0')));
  return ask([...spoken, ...menuItems], { min: width, max: width });
}

export const ivrRouter = Router();

// Prompt as response items: the neural-voice recording when ivr.audio.<key> is set
// (see scripts/ivr-audio.mjs), else the editable TTS text. Delete the audio setting
// row after editing a text to make the change audible again.
// The voice-order prompt — one continuous message (instruction + "לחץ סולמית
// לסיום"), played on first listen and replayed on no-speech. The # hint is part
// of the recording, so the TTS fallback here carries it too.
// The worked example ("למשל, כבה את הסלון בעוד חמש דקות") is heard ONCE: a
// caller who entered the voice command in any earlier call (that call's path
// carries 'nlu') hears the short form from then on, whether or not an order
// went through (user decision 2026-10-25). The current call already has its
// 'nlu' step appended before the prompt plays, so it is excluded. Decided once
// per call and kept on the session so the no-speech replay matches.
async function nluListenSpec(session) {
  if (session.data.nluShort == null) {
    const [row] = session.userId
      ? await query(
        "SELECT 1 AS seen FROM call_logs WHERE user_id = ? AND id <> ? AND menu_path LIKE '%nlu%' LIMIT 1",
        [session.userId, session.callLogId ?? 0],
      )
      : [];
    session.data.nluShort = Boolean(row);
  }
  return session.data.nluShort
    ? speak('ivr.nlu_listen_short', {}, 'אמרו את הבקשה לאחר הצפצוף. לחץ סולמית לסיום')
    : speak('ivr.nlu_listen', {}, 'אמרו את הבקשה לאחר הצפצוף, למשל: כבה את הסלון בעוד חמש דקות. לחץ סולמית לסיום');
}

async function speak(key, vars = {}, fallback = null) {
  const base = key.replace(/^ivr\./, '');
  // Dev line (NODE_ENV!=production) prefers a dev-only recording when one exists,
  // so admins can test a new take without touching the live file; production
  // always serves ivr.audio.<key> (see services/ivrAudio.js DEV_SCOPE).
  const audio = (env.nodeEnv !== 'production' && await getSetting(`ivr.audio_dev.${base}`))
    || await getSetting(`ivr.audio.${base}`);
  if (audio) return [{ f: audio }];
  const text = await getText(key, vars);
  if (text !== key) return [{ t: text }];
  // getText echoes the key when no settings row exists — newer prompts ship only
  // as recordings + an inline fallback here, with no seeded text row. For those,
  // the text the admin saved on the recordings page (ivr.audio_text.<key>) is what
  // the line's own voice reads while there is no recording: correcting a word
  // there is heard on the next call, without making a recording.
  // The dev line reads the demo text first, so new wording is heard there before a publish.
  const saved = String((env.nodeEnv !== 'production' && await getSetting(`ivr.audio_text_dev.${base}`))
    || await getSetting(`ivr.audio_text.${base}`) || '').trim();
  if (saved) return [{ t: speakable(saved, vars) }];
  return [{ t: fallback || text }];
}

async function mainMenu(session, message = null) {
  session.state = 'MAIN';
  session.invalidCount = 0;
  // Personal greeting (recordings key 'greeting'): play the recording if one was
  // made — it is static, so it plays for every recognised caller — else speak the
  // editable text with {name} filled in. The dev line prefers the dev override
  // either way, so new wording/voice can be tried before publishing.
  const devLine = env.nodeEnv !== 'production';
  const greetAudio = (devLine && await getSetting('ivr.audio_dev.greeting')) || await getSetting('ivr.audio.greeting');
  let greeting = [];
  if (greetAudio) {
    greeting = [{ f: greetAudio }];
  } else if (session.userName) {
    const tpl = (devLine && await getSetting('ivr.audio_text_dev.greeting')) || await getSetting('ivr.audio_text.greeting') || 'שלום {name},';
    greeting = [{ t: tpl.replaceAll('{name}', session.userName) }];
  }
  let items;
  if (env.anthropic.apiKey) {
    // Voice command is option 1; on/off/schedule/status shift to 2-5 — the digit map
    // below matches. main_menu_voice recording via scripts/ivr-audio.mjs.
    items = [...greeting, ...await speak('ivr.main_menu_voice', {},
      'לומר בקשה בקול, הקישו 1, להדלקת מכשיר, הקישו 2, לכיבוי מכשיר, הקישו 3, לתזמון, הקישו 4, לשמיעת מצב המכשירים, הקישו 5')];
    // Phase 5 (2026-10-27): the service desk and the coming week, from the
    // shared menu tree. TTS until a recording exists (Edge TTS is down).
    // Per-number rollout (ivr.service_phones, '' = nobody): only listed callers hear them.
    if (await phoneAllowed('ivr.service_phones', session.phone)) {
      items.push(...await speak('ivr.main_menu_service', {}, 'לשירות לקוחות, הקישו 6'));
    }
    // No admin option on the phone, not even for a superadmin's own number:
    // caller ID can be spoofed (owner's decision 2026-11-05). Admin work is
    // WhatsApp only (services/secretary.js, Meta-verified sender).
  } else {
    const audio = await getSetting('ivr.audio.main_menu');
    items = audio
      ? [...greeting, { f: audio }]
      : [{ t: await getText('ivr.main_menu', { name: session.userName || '' }) }];
  }
  return ask(items, { message });
}

// ── Sales menu for UNREGISTERED callers (migration 53) ──
// An unknown caller-ID is a prospective customer, not an intruder: 1 = ordering
// info (then 1 = leave details), 2 = order in progress → voice message. A message
// becomes a support_messages row (source 'phone') in the admin inbox; the audio
// is copied from Yemot by src/services/voicemail.js.
async function salesMenu(session, message = null) {
  session.state = 'SALES_MENU';
  session.invalidCount = 0;
  return ask(await speak('ivr.sales_menu', {},
    'שלום, הגעתם לזימנא, למידע על זימנא הקישו 1, להזמנות הקישו 2'), { message });
}

async function salesRecord(session, topic, { promptKey = 'ivr.sales_record', fallback = 'אנא השאירו הודעה לאחר הצליל, בסיום הקישו סולמית' } = {}) {
  return recordMessage(session, topic, { state: 'SALES_RECORD',
    prompt: await speak(promptKey, {}, fallback) });
}
// One recording step for the sales menu and for an unanswered נציג transfer.
async function recordMessage(session, topic, { state, prompt }) {
  const folder = await voicemailFolder();
  const fileName = voicemailFileName(session.callLogId);
  session.data.vmTopic = topic;
  session.data.vmFile = `${folder}/${fileName}`;
  session.state = state;
  session.invalidCount = 0;
  await appendPath(session.callLogId, `vm:${topic}`);
  return askRecord(prompt, { folder, fileName, maxSeconds: 120 });
}

// נציג on the phone (2026-10-27): ring the agent's phone (ivr.agent_phone); when
// nobody answers within ivr.agent_ring_seconds Yemot sends the caller to
// ivr.agent_return_folder — this API extension — and AGENT_TRANSFER below offers
// a voice message, which becomes the ticket (support_messages, source 'phone',
// under the customer's account) for the inbox and the customer's פניות page.
// With no agent number configured the caller goes straight to the message.
async function agentTransfer(session) {
  const phone = String(await getSetting('ivr.agent_phone', '')).replace(/\D/g, '');
  const returnFolder = String(await getSetting('ivr.agent_return_folder', '')).trim();
  if (!phone) return agentRecord(session);
  if (!returnFolder) {
    // Without the API extension's path Yemot would drop an unanswered caller one
    // folder up, never back here — the voicemail promise could not be kept, so
    // the message is taken straight away until הגדרות carries the path.
    console.warn('[ivr] ivr.agent_return_folder is empty — נציג goes to voicemail without ringing');
    return agentRecord(session);
  }
  session.state = 'AGENT_TRANSFER';
  session.data.transferAt = Date.now();
  session.data.transferRing = Math.min(120, Math.max(5, Number(await getSetting('ivr.agent_ring_seconds', '25')) || 25));
  session.invalidCount = 0;
  await appendPath(session.callLogId, 'agent');
  return transfer(await speak('ivr.agent_transfer', {}, 'מעבירים אתכם לנציג, אנא המתינו'), {
    phone, ringSeconds: session.data.transferRing, goto: returnFolder,
  });
}
async function agentRecord(session) {
  return recordMessage(session, 'agent', { state: 'AGENT_RECORD',
    prompt: await speak('ivr.agent_record', {}, 'הנציג אינו זמין כרגע, אנא השאירו הודעה לאחר הצליל, בסיום הקישו סולמית, ונחזור אליכם בהקדם') });
}

// ── שירות לקוחות (option 6), rebuilt 2026-11-24 ──
// Two choices: 1 = the digital assistant tries to solve it (ask → AI answer →
// "did it help?"); 2 = leave a voice message for a callback. If the assistant
// can't answer, the caller is taken straight to the message. No live human
// transfer. Every prompt is an editable recording (ivr.svc_*), so the wording
// and voice are managed from the admin recordings page.
async function serviceMenu(session, message = null) {
  session.state = 'SVC_ROOT';
  session.invalidCount = 0;
  return ask(await speak('ivr.svc_menu', {},
    'לקבלת עזרה מהעוזר הדיגיטלי הקישו 1, להשארת הודעה ונחזור אליכם בהקדם הקישו 2, לחירום בלבד הקישו 3'), { message });
}
// Record a service voicemail → support ticket (reuses the SALES_RECORD completion
// path: # / hangup both file the ticket, then sales_thanks plays).
async function serviceLeaveMessage(session, preamble = null) {
  const leave = await speak('ivr.svc_leave', {},
    'אנא השאירו הודעה והסבירו את פנייתכם לאחר הצליל, בסיום הקישו סולמית, ונחזור אליכם בהקדם');
  return recordMessage(session, 'service', { state: 'SALES_RECORD', prompt: preamble ? [...preamble, ...leave] : leave });
}

// ── שירות → 3: חירום בלבד (2026-11-25) ──
// A guarded live transfer to whoever is on call now (emergencyOnCall: a day/time
// window, else the default admin). The confirm step keeps the line for real
// emergencies; no answer → a voice message, and that message fires an immediate
// email to the on-call admin + superadmins (an emergency is not a routine ticket,
// see salesVoicemailDone). Reuses the same Yemot transfer + return-folder path as
// נציג (agentTransfer) — the no-answer return is verified on real calls.
async function emergencyConfirm(session) {
  session.state = 'SVC_EMERGENCY_CONFIRM';
  session.invalidCount = 0;
  await appendPath(session.callLogId, 'svc_emergency');
  return ask(await speak('ivr.svc_emergency', {},
    'קו זה מיועד למקרי חירום בלבד, להעברת השיחה לנציג הקישו 1, לחזרה הקישו כוכבית'));
}
async function emergencyTransfer(session) {
  const { admin, phone, dialable, ringSeconds } = await currentOnCall();
  const returnFolder = String(await getSetting('ivr.agent_return_folder', '')).trim();
  // Remember who we tried so the missed-call alert reaches the right person.
  session.data.emergencyAdmin = admin ? { id: admin.id, name: admin.name, email: admin.email } : null;
  if (!dialable || !returnFolder) {
    // No reachable on-call number, or no return path configured → take a message
    // straight away (and still alert, since an emergency went unanswered).
    if (!returnFolder) console.warn('[ivr] ivr.agent_return_folder empty — emergency goes to voicemail without ringing');
    return emergencyLeaveMessage(session, [{ t: 'כרגע אין נציג זמין בקו.' }]);
  }
  session.state = 'SVC_EMERGENCY_RETURN';
  session.data.transferRing = ringSeconds;
  session.invalidCount = 0;
  await appendPath(session.callLogId, `emergency:${admin?.id ?? '?'}`);
  const transferMsg = await speak('ivr.svc_emergency_transfer', {}, 'מעבירים את שיחתכם לנציג, אנא המתינו');
  // Preferred: a Yemot routing extension that whispers to the on-call ("emergency,
  // press 1 to accept") before bridging — also keeps the call out of their personal
  // voicemail. We set its number per call, then hand the caller into it; on
  // no-answer / reject the extension's routing_end_goto returns here (SVC_EMERGENCY_RETURN).
  const routingExt = String(await getSetting(EMERGENCY_EXT_KEY, '')).trim();
  if (routingExt) {
    try {
      const folder = await writeEmergencyRouting({ ext: routingExt, phone, ring: ringSeconds });
      return say(transferMsg, { goto: folder });
    } catch (e) {
      console.error('[ivr] emergency routing-ext failed, falling back to direct transfer:', e.message);
    }
  }
  // Fallback: a direct inline transfer (no whisper) — the emergency still rings.
  return transfer(transferMsg, { phone, ringSeconds, goto: returnFolder });
}
// The emergency voice message = a ticket flagged 'emergency'; its completion
// triggers the alert (salesVoicemailDone). Same record step as the service message.
async function emergencyLeaveMessage(session, preamble = null) {
  const leave = await speak('ivr.svc_leave', {},
    'אנא השאירו הודעה והסבירו את פנייתכם לאחר הצליל, בסיום הקישו סולמית, ונחזור אליכם בהקדם');
  return recordMessage(session, 'emergency', { state: 'SALES_RECORD', prompt: preamble ? [...preamble, ...leave] : leave });
}
// An unanswered emergency: email the on-call admin we tried plus every active
// superadmin (so the owner always hears of it) right away. Best-effort — a mail
// failure must never break the call.
async function notifyMissedEmergency(session, ticketId, { hungUp }) {
  try {
    const recips = new Set();
    if (session.data.emergencyAdmin?.email) recips.add(session.data.emergencyAdmin.email);
    for (const r of await query("SELECT email FROM admins WHERE is_active = TRUE AND role = 'superadmin'")) {
      if (r.email) recips.add(r.email);
    }
    if (!recips.size) return;
    const who = session.data.emergencyAdmin?.name ? `התורן (${session.data.emergencyAdmin.name})` : 'התורן';
    const left = hungUp ? 'המתקשר ניתק מבלי להשאיר הודעה' : 'המתקשר השאיר הודעה';
    const body = `שיחת חירום הועברה ל${who} ולא נענתה.\n${left}.\nמספר המתקשר: ${session.phone || 'לא ידוע'}\nפנייה מס׳ ${ticketId}.\nיש לחזור למתקשר בהקדם.`;
    await Promise.allSettled([...recips].map((email) => sendEmail({
      to: email, subject: 'שעון שבת — שיחת חירום שלא נענתה', text: body, kind: 'health_alert', ref: `emergency:${ticketId}`,
    })));
  } catch (e) {
    console.error('emergency alert failed:', e.message);
  }
}

// Recording ended — # pressed / max length, or a hangup mid-message (Yemot keeps
// the file either way, see askRecord). File the ticket now so the number is in
// the inbox even if the audio copy lags; the WAV is fetched in the background.
// `hungUp`: the step ended with the hangup notification, not the # callback —
// in practice Yemot leaves no file then (see services/voicemail.js).
async function salesVoicemailDone(session, { hungUp = false } = {}) {
  const ticketId = await createPhoneTicket({
    phone: session.phone, callLogId: session.callLogId, topic: session.data.vmTopic, yemotFile: session.data.vmFile, hungUp,
    userId: session.userId ?? null,
  });
  await logAction({ type: 'ivr', id: null }, 'create', 'support_message', ticketId,
    { after: { source: 'phone', topic: session.data.vmTopic, phone: session.phone, hung_up: hungUp } });
  await appendPath(session.callLogId, hungUp ? 'vm_hangup' : 'vm_saved');
  await finishCall(session.callLogId, 'voicemail');
  // An emergency that reached a voicemail went unanswered — alert immediately
  // (fire-and-forget; the caller is being hung up and must not wait on email).
  if (session.data.vmTopic === 'emergency') notifyMissedEmergency(session, ticketId, { hungUp });
  endSession(session.callId);
  fetchVoicemailInBackground(ticketId);
}

// Schedules browser (main menu → תזמונים): plays one PLAN and navigates — the plan
// as the site shows it (name, channels, its on/off times by days; schedules.js
// describePlansHe), not one database row at a time. A row outside any plan is one item.
// 1 next, 2 previous (offered only from the 2nd), 3 delete THIS item (a whole plan), 4 add,
// 5 switch THIS item off / back on without deleting it (the site's toggle).
// The list is refetched on every hop so a delete or a parallel web change is
// always reflected; the index is clamped when the list shrinks.
async function schedBrowse(session, message = null) {
  session.state = 'SCHED_BROWSE';
  session.invalidCount = 0;
  const scheds = await listSchedules({ userId: session.userId });
  const items = describePlansHe(scheds);
  session.data.schedList = items.map((p) => ({ plan_id: p.plan_id, ids: p.ids, name: p.name, enabled: p.enabled, desc: p.desc }));
  if (!items.length) {
    return ask([
      ...await speak('ivr.sched_none', {}, 'אין תזמונים במערכת'),
      ...await speak('ivr.sched_browse_empty', {}, 'להוספת תזמון חדש, הקישו 4, לחזרה, הקישו כוכבית'),
    ], { message });
  }
  if (!(session.data.schedIdx >= 0) || session.data.schedIdx >= items.length) session.data.schedIdx = 0;
  const i = session.data.schedIdx;
  return ask([
    { t: `${i + 1} מתוך ${items.length}, ${session.data.schedList[i].desc},` },
    ...await speak('ivr.sched_browse_next', {}, 'לתזמון הבא, הקישו 1'),
    ...(i > 0 ? await speak('ivr.sched_browse_prev', {}, 'לתזמון הקודם, הקישו 2') : []),
    ...(session.data.schedList[i].enabled
      ? await speak('ivr.sched_browse_disable', {}, 'להשבתה בלי למחוק, הקישו 5')
      : await speak('ivr.sched_browse_enable', {}, 'להפעלה מחדש, הקישו 5')),
    ...await speak('ivr.sched_browse_ops', {}, 'למחיקת תזמון זה, הקישו 3, להוספת תזמון חדש, הקישו 4, לחזרה, הקישו כוכבית'),
  ], { message });
}

// The IVR add flow builds createSchedule fields per chosen type and sides
// ('both' | 'on' | 'off'); times/days were collected by the SCHED_* states below
// into session.data. Sides the user didn't pick are nulled even if stale values
// linger from an earlier attempt in the same call.
function schedFieldsFor(session) {
  const d = session.data;
  const hasOn = d.sides !== 'off';
  const hasOff = d.sides !== 'on';
  if (d.schedType === 'weekly') {
    return {
      repeat_type: 'weekly',
      on_day_of_week: hasOn ? d.on_day : null, on_time: hasOn ? d.on_time : null,
      off_day_of_week: hasOff ? d.off_day : null, off_time: hasOff ? d.off_time : null,
    };
  }
  if (d.schedType === 'daily') {
    return { repeat_type: 'weekly', on_time: hasOn ? d.on_time : null, off_time: hasOff ? d.off_time : null };
  }
  // once: OFF at or before the ON time means "past midnight" — roll to the next day.
  const base = ymdForDay(d.onceDay, d.relay.timezone);
  const roll = hasOn && hasOff && d.off_time <= d.on_time;
  return {
    repeat_type: 'once',
    on_time: hasOn ? d.on_time : null, on_date: hasOn ? base : null,
    off_time: hasOff ? d.off_time : null, off_date: hasOff ? (roll ? nextYmd(base) : base) : null,
  };
}

// Invalid schedule (rule violation / time already past) → error message + restart
// at the first data step of the chosen type+sides.
async function schedRestart(session) {
  const message = await speak('ivr.sched_invalid');
  const d = session.data;
  if (d.schedType === 'once') {
    session.state = 'SCHED_ONCE_DAY';
    return ask(await speak('ivr.sched_once_day', {}, 'לתזמון להיום, הקישו 1, למחר, הקישו 2'), { message });
  }
  if (d.schedType === 'weekly') {
    if (d.sides === 'off') {
      session.state = 'SCHED_OFF_DAY';
      return ask(await speak('ivr.sched_off_day'), { message });
    }
    session.state = 'SCHED_ON_DAY';
    return ask(await speak('ivr.sched_on_day'), { message });
  }
  if (d.sides === 'off') {
    session.state = 'SCHED_OFF_TIME';
    return ask(await speak('ivr.sched_off_time'), { min: 4, max: 4, message });
  }
  session.state = 'SCHED_ON_TIME';
  return ask(await speak('ivr.sched_on_time'), { min: 4, max: 4, message });
}

// All collected → validate, then read back for confirmation. Called from the last
// data step, which differs per sides (ON-only ends at ON_TIME).
async function schedFinalize(session) {
  try {
    session.data.schedFields = schedFieldsFor(session);
    validateScheduleRules(session.data.schedFields, { tz: session.data.relay.timezone || 'Asia/Jerusalem' });
  } catch {
    return schedRestart(session);
  }
  session.state = 'SCHED_CONFIRM';
  return ask(await schedConfirmItems(session));
}

async function schedConfirmItems(session) {
  const d = session.data;
  const f = d.schedFields;
  // Both-sides weekly keeps the seeded ivr.sched_confirm template (recording compat).
  if (d.schedType === 'weekly' && d.sides === 'both') {
    return [{ t: await getText('ivr.sched_confirm', {
      relay: d.relay.name,
      on_day: DAY_NAMES_HE[f.on_day_of_week], on_time: f.on_time,
      off_day: DAY_NAMES_HE[f.off_day_of_week], off_time: f.off_time,
    }) }];
  }
  const typeHe = d.schedType === 'daily' ? 'יומי' : d.schedType === 'weekly' ? 'שבועי' : 'חד פעמי';
  const when = d.schedType === 'once' ? (d.onceDay === 'tomorrow' ? ' מחר' : ' היום') : '';
  const sides = [];
  if (f.on_time) {
    sides.push(`הדלקה${f.on_day_of_week != null ? ` ביום ${DAY_NAMES_HE[f.on_day_of_week]}` : ''} בשעה ${f.on_time}`);
  }
  if (f.off_time) {
    const nextDay = d.schedType === 'once' && f.on_date && f.off_date !== f.on_date ? 'למחרת ' : '';
    sides.push(`כיבוי ${nextDay}${f.off_day_of_week != null ? `ביום ${DAY_NAMES_HE[f.off_day_of_week]} ` : ''}בשעה ${f.off_time}`);
  }
  return [
    { t: `תזמון ${typeHe} לממסר ${d.relay.name}${when}: ${sides.join(', ')},` },
    ...await speak('ivr.nlu_confirm', {}, 'להקיש 1 לאישור, 2 לביטול'),
  ];
}

async function relayMenu(session, ctx) {
  const relays = await enabledRelaysForUser(session.userId);
  if (relays.length === 0) {
    await finishCall(session.callLogId, 'abandoned');
    endSession(session.callId);
    return sayAndHangup(await speak('ivr.no_relays'));
  }
  session.data.ctx = ctx;

  // [D18] exactly one enabled relay + immediate context → skip the menu.
  if (relays.length === 1 && (ctx === 'on' || ctx === 'off')) {
    return runImmediate(session, relays[0]);
  }

  session.state = 'RELAY_SELECT';
  const itemTpl = await getText('ivr.relay_menu_item');
  const prompt = relays
    .map((r) => itemTpl.replaceAll('{name}', r.name).replaceAll('{digit}', String(r.ivr_digit)))
    .join(', ');
  // Fixed-width entry (min===max), same pattern as the reliably-working main menu —
  // a variable min<max range left every real call stuck unanswered at this exact
  // step (confirmed via call_logs: every real call reaching RELAY_SELECT was
  // abandoned, min=1/max=2 never actually submitted on Yemot's real DTMF collection).
  // Width = the longest code this user has (1 digit for 1–9, 2 for 10–99, …);
  // codes are matched by numeric value, so a short code is keyed with leading
  // zeros when a longer one exists (e.g. 01 when another relay is 12).
  const width = String(Math.max(1, ...relays.map((r) => Number(r.ivr_digit) || 1))).length;
  return ask(prompt, { min: width, max: width });
}

async function runImmediate(session, relay) {
  const action = session.data.ctx;
  await appendPath(session.callLogId, `relay:${relay.ivr_digit}`);
  const result = await sendImmediateCommand({
    relayId: relay.id, action, source: 'ivr', callId: session.callLogId, userId: session.userId,
  });
  await logAction({ type: 'ivr', id: session.userId }, 'command', 'relay', relay.id, { after: { action, status: result.status } });
  await appendPath(session.callLogId, result.status === 'acked' ? `ok:${result.verify || 'acked'}` : `fail:${result.fail_reason}`);
  await finishCall(session.callLogId, 'command');
  // [D19] back to MAIN, not hangup — allow another action.
  return mainMenu(session, await cmdFeedback(result));
}

// What the channel meter saw after the command (services/commands.js
// verifyCommand), spoken honestly. Inline fallbacks; recordings via
// scripts/ivr-audio.mjs once the texts settle.
async function cmdFeedback(result) {
  if (result.status !== 'acked') {
    if (result.fail_reason === 'stuck_on') return speak('ivr.cmd_stuck_on', {}, 'שימו לב, המכשיר לא כובה בפועל, החשמל עדיין זורם אליו');
    if (result.fail_reason === 'not_switched') return speak('ivr.cmd_not_switched', {}, 'אירעה שגיאה, המכשיר לא ביצע את הפקודה');
    return speak('ivr.cmd_offline');
  }
  if (result.verify === 'flow' || result.verify === 'off_ok') return speak('ivr.cmd_verified', {}, 'הפקודה בוצעה ואומתה');
  if (result.verify === 'closed') return speak('ivr.cmd_closed', {}, 'הפקודה בוצעה, המכשיר מקבל חשמל אך כמעט אינו צורך, ייתכן שהוא כבוי במתג שלו');
  if (result.verify === 'no_flow') return speak('ivr.cmd_no_flow', {}, 'הפקודה התקבלה, אך לא נמדדת צריכת חשמל במכשיר, ייתכן שהוא כבוי במתג שלו');
  return speak('ivr.cmd_ok');
}

async function runStatus(session) {
  const relays = await enabledRelaysForUser(session.userId);
  if (relays.length === 0) {
    endSession(session.callId);
    return sayAndHangup(await speak('ivr.no_relays'));
  }
  // Relay names are user data (TTS); states are recorded fragments when available.
  // Juxtaposes name + state directly, superseding the ivr.status_item template.
  const stateItems = {
    on: await speak('ivr.state_on'),
    off: await speak('ivr.state_off'),
    unknown: await speak('ivr.state_unknown'),
  };
  const items = relays.flatMap((r) => [
    { t: `${r.name},` },
    ...(stateItems[r.current_state] || stateItems.unknown),
  ]);
  await appendPath(session.callLogId, 'status');
  await finishCall(session.callLogId, 'status');
  return mainMenu(session, items);
}

async function invalidInput(session) {
  session.invalidCount += 1;
  if (session.invalidCount >= 3) {
    await finishCall(session.callLogId, 'abandoned');
    endSession(session.callId);
    return sayAndHangup(await speak('ivr.goodbye'));
  }
  return ask(await speak('ivr.invalid_input'));
}

async function authFailed(session, phone) {
  await recordFailure(phone, 'ivr_pin');
  await appendPath(session.callLogId, 'auth_fail');
  if (await isLockedOut(phone, 'ivr_pin')) {
    await finishCall(session.callLogId, 'auth_fail');
    endSession(session.callId);
    return sayAndHangup(await speak('ivr.locked_out'));
  }
  session.invalidCount += 1;
  if (session.invalidCount >= 3) {
    await finishCall(session.callLogId, 'auth_fail');
    endSession(session.callId);
    return sayAndHangup(await speak('ivr.goodbye'));
  }
  // Generic failure — no hint which part was wrong.
  return ask(await speak('ivr.pin_prompt'), { min: 4, max: 4, message: await speak('ivr.auth_fail') });
}

// Token in the path (/ivr/<token>) — Yemot's api_link appends its params with '?'
// even when the URL already has a query string, which would mangle a ?token= query.
// The bare /ivr?token= form still works for manual testing.
// Constant-time token check — a plain !== leaks the match length through timing.
const tokenValid = (given) => {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(env.ivrToken || ''));
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
};

// Replay this webhook step against the dev server and hand its answer back to
// Yemot verbatim. An origin gets /ivr/<our token> appended (staging copies the
// production .env, so the token matches); a full URL containing /ivr is used
// as-is. 25s cap: comfortably inside Yemot's wait, and the caller hears silence
// meanwhile, so a dead dev server fails fast into the error message.
async function forwardToDev(req) {
  const base = env.ivrDevForwardUrl.replace(/\/+$/, '');
  const target = base.includes('/ivr') ? base : `${base}/ivr/${encodeURIComponent(env.ivrToken)}`;
  const qs = req.originalUrl.split('?')[1] || '';
  const url = qs ? `${target}${target.includes('?') ? '&' : '?'}${qs}` : target;
  const r = await fetch(url, { headers: { 'X-IVR-Forwarded': '1' }, signal: AbortSignal.timeout(25_000) });
  if (!r.ok) throw new Error(`dev server answered ${r.status}`);
  return r.text();
}

ivrRouter.get(['/ivr', '/ivr/:token'], async (req, res, next) => {
  try {
    if (!tokenValid(req.params.token || req.query.token)) {
      console.warn(`IVR: bad token from ${req.ip}`);
      recordFailure(String(req.ip || '').slice(0, 15), 'ivr_token').catch(() => {}); // counted by monitor/guardian.js
      return res.status(403).send('forbidden');
    }
    res.type('text/plain; charset=utf-8');

    // Step trace (cheap at our call volume): post-step state, handling duration and
    // response head — correlates what the caller heard with server timing when a
    // "no response from API" only reproduces on real calls.
    const t0 = Date.now();
    const send0 = res.send.bind(res);
    res.send = (body) => {
      const cid = String(req.query.ApiCallId || '');
      console.log(`IVR[${cid.slice(0, 8)}] ${getSession(cid)?.state || '-'} +${Date.now() - t0}ms ${String(body).length}b: ${String(body).slice(0, 140)}`);
      return send0(body);
    };

    const callId = String(req.query.ApiCallId || '');
    if (!callId) return res.send(sayAndHangup('שגיאה'));
    const phone = normalizePhone(req.query.ApiPhone);

    // ── Dev forwarding ── calls from the test phones in ivr.dev_forward_phones are
    // proxied, step by step (hangups included), to the staging server so a new
    // menu build is tested on the real number with the Yemot extension untouched.
    // Only when IVR_DEV_FORWARD_URL is set (production); the marker header stops a
    // misconfigured staging server from forwarding back (loop guard).
    const forwarded = req.get('X-IVR-Forwarded') === '1';
    if (env.ivrDevForwardUrl && !forwarded && phone && parsePhoneList(await getSetting('ivr.dev_forward_phones')).has(phone)) {
      try {
        return res.send(await forwardToDev(req));
      } catch (e) {
        console.error(`IVR dev forward failed (${phone}):`, e.message);
        return res.send(sayAndHangup('שרת הבדיקות אינו זמין'));
      }
    }

    let session = getSession(callId);

    // Hangup notification → close the log honestly (§4.1.7).
    if (req.query.ApiHangup !== undefined || req.query.hangup === 'yes') {
      if (session) {
        if (session.state === 'SALES_RECORD' || session.state === 'AGENT_RECORD') {
          // Hung up during the record step — file the number; Yemot has not
          // kept the audio on any such call despite the keep-on-hangup flag.
          await salesVoicemailDone(session, { hungUp: true });
        } else if (session.state === 'AGENT_TRANSFER' || session.state === 'AGENT_RETURN') {
          // Hung up while ringing the agent, after talking to them, or at the return question.
          await finishCall(session.callLogId, 'agent');
          endSession(callId);
        } else if (session.state === 'SVC_HELPED') {
          // Heard the assistant's answer and hung up without pressing a key — served.
          await finishCall(session.callLogId, 'service');
          endSession(callId);
        } else if (session.state === 'SVC_EMERGENCY_RETURN') {
          // Hung up while ringing the on-call, or after speaking with them. We never
          // got to a voicemail, so there is nothing to alert on — just close it.
          await finishCall(session.callLogId, 'service');
          endSession(callId);
        } else {
          await finishCall(session.callLogId, session.data.salesInfo ? 'info' : 'abandoned');
          endSession(callId);
        }
      }
      return res.send('ok');
    }

    // ── Call arrives (no session) ──
    if (!session) {
      const callLogId = await startCall(callId, phone);
      if (await isLockedOut(phone, 'ivr_pin')) {
        await finishCall(callLogId, 'auth_fail');
        return res.send(sayAndHangup(await speak('ivr.locked_out')));
      }
      // Forwarded test call from a phone in ivr.dev_guest_phones: pretend the number
      // is unregistered so the new-customer (sales) menu can be tested from a phone
      // that is really a customer — staging shares the production DB.
      const asGuest = forwarded && parsePhoneList(await getSetting('ivr.dev_guest_phones')).has(phone);
      const user = asGuest ? null : await findUserByPhone(phone);
      // Suspended → treated as not found (no info leak).
      if (user && user.status === 'active') {
        session = createSession(callId, {
          callLogId, phone, userId: user.id, userName: user.full_name, requirePin: Boolean(user.require_pin),
          // Per-number rollout of the נציג transfer (ivr.agent_transfer_phones, '' = nobody):
          // other callers keep the callback ticket.
          agentTransfer: await phoneAllowed('ivr.agent_transfer_phones', phone),
        });
        await setCallUser(callLogId, user.id);
        if (user.require_pin) {
          session.state = 'AUTH_PIN';
          session.data.pinUser = user;
          await appendPath(callLogId, 'pin');
          return res.send(ask(await speak('ivr.pin_prompt'), { min: 4, max: 4 }));
        }
        await appendPath(callLogId, 'main');
        return res.send(await mainMenu(session));
      }
      // Unknown caller with a pending phone-add verification: the campaign call may
      // not have reached them (filtered/kosher lines) — calling US from the new
      // number proves the same ownership, so read the code back instead of refusing.
      const pendingCode = await pendingPhoneAddCode(phone);
      if (pendingCode) {
        const digits = pendingCode.split('').join(', ');
        await appendPath(callLogId, 'phone_add_code');
        await finishCall(callLogId, 'status');
        return res.send(sayAndHangup([{
          t: `שלום, קוד האימות לצירוף מספר זה הוא: ${digits}, שוב: ${digits}, יש להקליד את הקוד באתר, להתראות`,
        }]));
      }
      // Unregistered (or suspended) caller-ID → sales menu (SALES_* states): info
      // about ordering, or a voice message for the admin inbox. There is deliberately
      // no code-entry path into an account: users must call from a registered number.
      // Refresh this number's contact card if it already has one. A call alone does
      // NOT open a new card (the call is still in the call log, and the admin can open
      // a card from there).
      await ensureContact(phone, { channel: 'phone', actor: { type: 'ivr' }, create: false });
      session = createSession(callId, { callLogId, phone, userId: null, userName: null });
      await appendPath(callLogId, 'sales');
      return res.send(await salesMenu(session));
    }

    // Yemot re-sends every prior val= on the query string across the whole call rather
    // than just the newest one, so from the 2nd digit-collecting step onward this
    // arrives as an array (e.g. ["2","1"]) — take the last (current) entry, not the
    // whole array (String(array) joins with commas and never matches anything).
    const rawVal = req.query.val;
    const input = String(Array.isArray(rawVal) ? rawVal[rawVal.length - 1] : (rawVal ?? '')).trim();

    switch (session.state) {
      // ── unregistered caller: sales menu → ordering info / voice message ──
      case 'SALES_MENU': {
        // 1 = מידע על זימנא → play the info prompt and then take a voice message
        // (the info itself invites the caller to leave one); 2 = הזמנות → a message.
        if (input === '1') {
          await appendPath(session.callLogId, 'sales_info');
          return res.send(await salesRecord(session, 'info', {
            promptKey: 'ivr.sales_info',
            fallback: 'זימנא מציעה שעון שבת חכם הנשלט מהאתר ומהטלפון. לפרטים נוספים בקרו באתר שלנו בכתובת זימנא נקודה קו נקודה איי אל, או השאירו הודעה בקול ברור לאחר הצליל, בסיום הקישו סולמית, ונחזור אליכם בהקדם, תודה',
          }));
        }
        if (input === '2') return res.send(await salesRecord(session, 'order_status', {
          promptKey: 'ivr.sales_record',
          fallback: 'להזמנות, אנא השאירו הודעה עם שמכם ומספר הטלפון לאחר הצליל, בסיום הקישו סולמית, ונחזור אליכם בהקדם',
        }));
        return res.send(await invalidInput(session));
      }
      case 'SALES_RECORD':
      case 'AGENT_RECORD': {
        // Any callback in this state means the recording step finished.
        await salesVoicemailDone(session);
        return res.send(sayAndHangup(await speak('ivr.sales_thanks', {},
          'תודה, ההודעה התקבלה וניצור עמכם קשר בהקדם, להתראות')));
      }
      // ── נציג: the call is back from the transfer ──
      case 'AGENT_TRANSFER': {
        // Yemot does not say whether the agent answered, and timing cannot tell a
        // short conversation from a no-answer — so the caller is asked (one key).
        session.state = 'AGENT_RETURN';
        session.invalidCount = 0;
        return res.send(ask(await speak('ivr.agent_return', {},
          'אם דיברתם עם הנציג, הקישו 1 לסיום, אם לא היה מענה, הקישו 2 להשארת הודעה')));
      }
      case 'AGENT_RETURN': {
        if (input === '2') return res.send(await agentRecord(session));
        if (input === '1' || input === '*' || input === '0') {
          await appendPath(session.callLogId, 'agent_done');
          await finishCall(session.callLogId, 'agent');
          endSession(callId);
          return res.send(sayAndHangup(await speak('ivr.agent_done', {}, 'תודה, להתראות')));
        }
        session.invalidCount = (session.invalidCount || 0) + 1;
        if (session.invalidCount >= 3) return res.send(await agentRecord(session)); // the safe default: take the message
        return res.send(ask(await speak('ivr.agent_return', {},
          'אם דיברתם עם הנציג, הקישו 1 לסיום, אם לא היה מענה, הקישו 2 להשארת הודעה')));
      }

      // ── auth: known caller with require_pin ──
      case 'AUTH_PIN': {
        const user = session.data.pinUser;
        if (!/^\d{4}$/.test(input) || !verifyPin(user, input)) {
          return res.send(await authFailed(session, session.phone));
        }
        await appendPath(session.callLogId, 'main');
        return res.send(await mainMenu(session));
      }

      // ── main menu ──
      case 'MAIN': {
        if (input === '0' || input === '*') return res.send(await mainMenu(session));
        if (env.anthropic.apiKey) {
          // Voice-command build: 1=voice, 2=on, 3=off, 4=schedule, 5=status.
          if (input === '1') {
            await appendPath(session.callLogId, 'nlu');
            session.state = 'NLU_LISTEN';
            session.data.nluRetries = 0;
            session.data.nluPrev = null;
            // The "לחץ סולמית לסיום" hint is now baked into the nlu_listen
            // recording (one continuous sentence, one voice) — no separate TTS
            // item. maxSilence 3s (one timer governs both the after-speech pause and the no-speech wait; # ends instantly): returns after ~3s and
            // we replay the same message (see the empty-nlu branch below).
            return res.send(askVoice(await nluListenSpec(session), { maxSilence: 3 }));
          }
          if (input === '2' || input === '3') {
            await appendPath(session.callLogId, input === '2' ? 'immediate_on' : 'immediate_off');
            return res.send(await relayMenu(session, input === '2' ? 'on' : 'off'));
          }
          if (input === '4') {
            await appendPath(session.callLogId, 'schedule');
            session.data.schedIdx = 0;
            return res.send(await schedBrowse(session));
          }
          if (input === '5') return res.send(await runStatus(session));
          if (input === '6' && await phoneAllowed('ivr.service_phones', session.phone)) {
            await appendPath(session.callLogId, 'svc');
            return res.send(await serviceMenu(session));
          }
        } else {
          // Legacy build (no key): 1=on, 2=off, 3=schedule, 4=status.
          if (input === '1' || input === '2') {
            await appendPath(session.callLogId, input === '1' ? 'immediate_on' : 'immediate_off');
            return res.send(await relayMenu(session, input === '1' ? 'on' : 'off'));
          }
          if (input === '3') {
            await appendPath(session.callLogId, 'schedule');
            session.data.schedIdx = 0;
            return res.send(await schedBrowse(session));
          }
          if (input === '4') return res.send(await runStatus(session));
        }
        return res.send(await invalidInput(session));
      }

      // ── natural-language voice command: transcribe → interpret → confirm → run ──
      case 'NLU_LISTEN': {
        const rawNlu = req.query.nlu;
        const spoken = String(Array.isArray(rawNlu) ? rawNlu[rawNlu.length - 1] : (rawNlu ?? '')).trim();
        if (!spoken) {
          // No speech within the 2s window — replay the SAME full message (per
          // the user's request), up to 2 times, then fall back to the main menu.
          session.data.nluRetries = (session.data.nluRetries || 0) + 1;
          if (session.data.nluRetries <= 2) {
            return res.send(askVoice(await nluListenSpec(session), { maxSilence: 3 }));
          }
          return res.send(await mainMenu(session, await speak('ivr.nlu_giveup', {}, 'לא זוהה דיבור, חוזרים לתפריט הראשי')));
        }
        // Interpret and answer inline when the model is quick (the usual ~3s).
        // Past 20s a spoken ack goes out so the caller knows we're still working,
        // and the result is delivered on Yemot's poll-back (NLU_WAIT).
        return res.send(await nluInterpret(session, spoken, { prevText: session.data.nluPrev || null }));
      }
      case 'NLU_WAIT': {
        const pending = session.data.nluPromise;
        session.data.nluPromise = null;
        if (!pending) return res.send(await mainMenu(session));
        return res.send(await nluDeliver(session, await pending));
      }
      case 'NLU_CONFIRM': {
        if (input === '2') return res.send(await mainMenu(session));
        if (input !== '1') return res.send(await invalidInput(session));
        let unacked; let results;
        try {
          ({ unacked, results } = await runNluActions({ userId: session.userId, actions: session.data.nluActions, tz: session.data.nluTz, source: 'ivr', callId: session.callLogId }));
        } catch (e) {
          console.error('IVR NLU execute error:', e);
          return res.send(await mainMenu(session, await speak('ivr.nlu_exec_error', {}, 'אירעה שגיאה בביצוע הבקשה')));
        }
        await appendPath(session.callLogId, unacked ? 'nlu_fail_exec' : 'nlu_done');
        await finishCall(session.callLogId, 'command');
        // One honest verdict: the first failure, else the first "accepted but
        // nothing flows", else done.
        const worst = results.find((x) => x.status !== 'acked') || results.find((x) => x.verify === 'no_flow');
        const feedback = worst ? await cmdFeedback(worst) : await speak('ivr.nlu_done', {}, 'הבקשה בוצעה');
        return res.send(await mainMenu(session, feedback));
      }

      // ── שירות לקוחות: 1 = digital assistant, 2 = leave a message ──
      case 'SVC_ROOT': {
        if (input === '*' || input === '0') return res.send(await mainMenu(session));
        if (input === '1') {
          session.state = 'SVC_ASK';
          session.data.svcRetries = 0;
          await appendPath(session.callLogId, 'svc_assist');
          return res.send(askVoice(await speak('ivr.svc_ask', {}, 'אמרו את שאלתכם או את הבעיה לאחר הצפצוף, בסיום לחץ סולמית'), { maxSilence: 3 }));
        }
        if (input === '2') {
          await appendPath(session.callLogId, 'svc_msg');
          return res.send(await serviceLeaveMessage(session));
        }
        if (input === '3') return res.send(await emergencyConfirm(session));
        return res.send(await invalidInput(session));
      }
      // ── שירות → 3 חירום: confirm, then a live transfer to the on-call admin ──
      case 'SVC_EMERGENCY_CONFIRM': {
        if (input === '1') return res.send(await emergencyTransfer(session));
        if (input === '*' || input === '0') return res.send(await serviceMenu(session));
        return res.send(await invalidInput(session));
      }
      // The call is back from the emergency transfer. Yemot can't tell us whether
      // the on-call answered, so (per the owner's decision) we go straight to a
      // message: a caller who was helped just hangs up, one who wasn't leaves it.
      case 'SVC_EMERGENCY_RETURN': {
        return res.send(await emergencyLeaveMessage(session,
          [{ t: 'אם פנייתכם לא טופלה, השאירו הודעה לאחר הצליל, אחרת ניתן לנתק.' }]));
      }
      case 'SVC_ASK': {
        const raw = req.query.nlu;
        const spoken = String(Array.isArray(raw) ? raw[raw.length - 1] : (raw ?? '')).trim();
        if (!spoken) {
          session.data.svcRetries = (session.data.svcRetries || 0) + 1;
          if (session.data.svcRetries <= 2) {
            return res.send(askVoice(await speak('ivr.svc_ask', {}, 'אמרו את שאלתכם או את הבעיה לאחר הצפצוף, בסיום לחץ סולמית'), { maxSilence: 3 }));
          }
          return res.send(await serviceLeaveMessage(session, [{ t: 'לא שמעתי בקשה.' }]));
        }
        // "בודק" at once, the answer on the poll-back (SVC_WAIT).
        return res.send(await svcAssist(session, spoken));
      }
      case 'SVC_WAIT':
        return res.send(await svcAssistWait(session));
      case 'SVC_HELPED': {
        if (input === '1') {
          await appendPath(session.callLogId, 'svc_done');
          await finishCall(session.callLogId, 'service');
          endSession(callId);
          return res.send(sayAndHangup(await speak('ivr.svc_done', {}, 'שמחים לעזור, להתראות')));
        }
        if (input === '2') {
          await appendPath(session.callLogId, 'svc_msg');
          return res.send(await serviceLeaveMessage(session));
        }
        return res.send(await invalidInput(session));
      }
      // ── מוקד שירות: digits into the shared tree ──
      case 'SVC_MENU': {
        if (input === '*') return res.send(await mainMenu(session));
        // Fixed-width menus: "01" is the engine's 1, "00" its 0.
        const choice = (session.data.svcWidth || 1) > 1 && /^\d+$/.test(String(input)) ? String(Number(input)) : input;
        const r = await menuStep(svcCtx(session), session.data.svc || { node: 'service', data: {} }, choice);
        if (r.state?.node === 'main' && !r.action && !r.done) return res.send(await mainMenu(session)); // 9 / an unknown state
        return res.send(await svcDeliver(session, r));
      }
      // ── מוקד שירות: a node that asked for words — speech-to-text into the tree ──
      case 'SVC_VOICE': {
        const raw = req.query.nlu;
        const spoken = String(Array.isArray(raw) ? raw[raw.length - 1] : (raw ?? '')).trim();
        if (!spoken) {
          session.data.svcRetries = (session.data.svcRetries || 0) + 1;
          if (session.data.svcRetries <= 2) return res.send(askVoice(session.data.svcPrompt?.length ? session.data.svcPrompt : [{ t: 'אמרו את התשובה לאחר הצפצוף' }], { maxSilence: 3 }));
          return res.send(await mainMenu(session, await speak('ivr.nlu_giveup', {}, 'לא זוהה דיבור, חוזרים לתפריט הראשי')));
        }
        const r = await menuStep(svcCtx(session), session.data.svc || { node: 'service', data: {} }, spoken);
        return res.send(await svcDeliver(session, r));
      }

      // ── schedules browser: 1 next / 2 previous / 3 delete current / 4 add ──
      case 'SCHED_BROWSE': {
        if (input === '*' || input === '0') return res.send(await mainMenu(session));
        if (input === '4') {
          await appendPath(session.callLogId, 'sched_add');
          return res.send(await relayMenu(session, 'sched'));
        }
        const list = session.data.schedList || [];
        if (!list.length) return res.send(await invalidInput(session));
        if (input === '1') {
          session.data.schedIdx = (session.data.schedIdx + 1) % list.length;
          return res.send(await schedBrowse(session));
        }
        if (input === '2') {
          if (session.data.schedIdx === 0) return res.send(await invalidInput(session));
          session.data.schedIdx -= 1;
          return res.send(await schedBrowse(session));
        }
        if (input === '5') {
          // Off / back on — the plan stays; nothing is deleted. Same call the site's toggle makes.
          const cur = list[session.data.schedIdx];
          const turnOn = !cur.enabled;
          const actor = `ivr:${session.userId}`;
          if (cur.plan_id) {
            const r = await setPlanEnabled({ userId: session.userId, planId: cur.plan_id, isEnabled: turnOn, actor });
            await logAction({ type: 'ivr', id: session.userId }, 'plan_toggle', 'schedule', r.first_id, { plan_id: r.plan_id, name: r.name, members: r.members, before: r.before, after: r.after, via: 'ivr_menu' });
          } else {
            for (const id of cur.ids) {
              await updateSchedule({ userId: session.userId, scheduleId: id, patch: { is_enabled: turnOn }, actor });
              await logAction({ type: 'ivr', id: session.userId }, 'update', 'schedule', id, { after: { is_enabled: turnOn, via: 'ivr_menu' } });
            }
          }
          await appendPath(session.callLogId, turnOn ? 'sched_enabled' : 'sched_disabled');
          return res.send(await schedBrowse(session, turnOn
            ? await speak('ivr.sched_enabled', {}, 'הופעל מחדש')
            : await speak('ivr.sched_disabled', {}, 'הושבת, ולא נמחק')));
        }
        if (input === '3') {
          await appendPath(session.callLogId, 'sched_del');
          session.data.delSched = list[session.data.schedIdx];
          session.state = 'SCHED_DEL_CONFIRM';
          return res.send(ask([
            // A plan is deleted whole: say so by name instead of re-reading all of it.
            { t: session.data.delSched.plan_id ? `למחיקת כל התוכנית ${session.data.delSched.name}, על כל התזמונים שבה,` : `למחיקת ${session.data.delSched.desc},` },
            ...await speak('ivr.sched_del_confirm', {}, 'להקיש 1 לאישור, 2 לביטול'),
          ]));
        }
        return res.send(await invalidInput(session));
      }
      case 'SCHED_DEL_CONFIRM': {
        if (input === '2') return res.send(await schedBrowse(session));
        if (input !== '1') return res.send(await invalidInput(session));
        // Soft delete (restorable from the admin panel) — never a hard DELETE.
        const del = session.data.delSched;
        if (del.plan_id) {
          // The whole plan, as the caller heard it — one soft delete, one log entry.
          const info = await deletePlan({ userId: session.userId, planId: del.plan_id, actor: `ivr:${session.userId}` });
          await logAction({ type: 'ivr', id: session.userId }, 'delete', 'schedule', info.first_id, { after: { via: 'ivr_menu', plan_id: info.plan_id, name: info.name, members: info.members } });
        } else {
          for (const id of del.ids) {
            await deleteSchedule({ userId: session.userId, scheduleId: id, actor: `ivr:${session.userId}` });
            await logAction({ type: 'ivr', id: session.userId }, 'delete', 'schedule', id, { after: { via: 'ivr_menu' } });
          }
        }
        await appendPath(session.callLogId, 'sched_deleted');
        await finishCall(session.callLogId, 'schedule');
        return res.send(await schedBrowse(session, await speak('ivr.sched_deleted', {}, 'התזמון נמחק')));
      }

      // ── dynamic relay menu (immediate + schedule contexts) ──
      case 'RELAY_SELECT': {
        if (input === '*') return res.send(await mainMenu(session));
        const digit = Number(input);
        const relays = await enabledRelaysForUser(session.userId);
        const relay = relays.find((r) => r.ivr_digit === digit);
        if (!relay) return res.send(await invalidInput(session));
        if (session.data.ctx === 'sched') {
          session.data.relay = relay;
          session.state = 'SCHED_TYPE';
          await appendPath(session.callLogId, `relay:${digit}`);
          return res.send(ask(await speak('ivr.sched_type', {},
            'לתזמון חד פעמי, הקישו 1, לתזמון יומי קבוע, הקישו 2, לתזמון שבועי, הקישו 3')));
        }
        return res.send(await runImmediate(session, relay));
      }

      // ── schedule add: type → sides → (day) → times → confirm; mirrors the app,
      // including one-sided schedules (only ON or only OFF) ──
      case 'SCHED_TYPE': {
        const schedType = { 1: 'once', 2: 'daily', 3: 'weekly' }[input];
        if (!schedType) return res.send(await invalidInput(session));
        session.data.schedType = schedType;
        session.state = 'SCHED_SIDES';
        return res.send(ask(await speak('ivr.sched_sides', {},
          'לתזמון הדלקה וכיבוי, הקישו 1, להדלקה בלבד, הקישו 2, לכיבוי בלבד, הקישו 3')));
      }
      case 'SCHED_SIDES': {
        const sides = { 1: 'both', 2: 'on', 3: 'off' }[input];
        if (!sides) return res.send(await invalidInput(session));
        session.data.sides = sides;
        if (session.data.schedType === 'once') {
          session.state = 'SCHED_ONCE_DAY';
          return res.send(ask(await speak('ivr.sched_once_day', {}, 'לתזמון להיום, הקישו 1, למחר, הקישו 2')));
        }
        if (session.data.schedType === 'weekly') {
          if (sides === 'off') {
            session.state = 'SCHED_OFF_DAY';
            return res.send(ask(await speak('ivr.sched_off_day')));
          }
          session.state = 'SCHED_ON_DAY';
          return res.send(ask(await speak('ivr.sched_on_day')));
        }
        if (sides === 'off') {
          session.state = 'SCHED_OFF_TIME';
          return res.send(ask(await speak('ivr.sched_off_time'), { min: 4, max: 4 }));
        }
        session.state = 'SCHED_ON_TIME';
        return res.send(ask(await speak('ivr.sched_on_time'), { min: 4, max: 4 }));
      }
      case 'SCHED_ONCE_DAY': {
        if (!/^[12]$/.test(input)) return res.send(await invalidInput(session));
        session.data.onceDay = input === '1' ? 'today' : 'tomorrow';
        if (session.data.sides === 'off') {
          session.state = 'SCHED_OFF_TIME';
          return res.send(ask(await speak('ivr.sched_off_time'), { min: 4, max: 4 }));
        }
        session.state = 'SCHED_ON_TIME';
        return res.send(ask(await speak('ivr.sched_on_time'), { min: 4, max: 4 }));
      }

      // ── schedule add flow, shared time steps (type set in SCHED_TYPE) ──
      case 'SCHED_ON_DAY': {
        if (!/^[1-7]$/.test(input)) return res.send(await invalidInput(session));
        session.data.on_day = Number(input);
        session.state = 'SCHED_ON_TIME';
        return res.send(ask(await speak('ivr.sched_on_time'), { min: 4, max: 4 }));
      }
      case 'SCHED_ON_TIME': {
        if (!/^([01]\d|2[0-3])[0-5]\d$/.test(input)) return res.send(await invalidInput(session));
        session.data.on_time = `${input.slice(0, 2)}:${input.slice(2)}`;
        if (session.data.sides === 'on') return res.send(await schedFinalize(session));
        if (session.data.schedType === 'weekly') {
          session.state = 'SCHED_OFF_DAY';
          return res.send(ask(await speak('ivr.sched_off_day')));
        }
        session.state = 'SCHED_OFF_TIME';
        return res.send(ask(await speak('ivr.sched_off_time'), { min: 4, max: 4 }));
      }
      case 'SCHED_OFF_DAY': {
        if (!/^[1-7]$/.test(input)) return res.send(await invalidInput(session));
        session.data.off_day = Number(input);
        session.state = 'SCHED_OFF_TIME';
        return res.send(ask(await speak('ivr.sched_off_time'), { min: 4, max: 4 }));
      }
      case 'SCHED_OFF_TIME': {
        if (!/^([01]\d|2[0-3])[0-5]\d$/.test(input)) return res.send(await invalidInput(session));
        session.data.off_time = `${input.slice(0, 2)}:${input.slice(2)}`;
        return res.send(await schedFinalize(session));
      }
      case 'SCHED_CONFIRM': {
        if (input === '2') return res.send(await mainMenu(session));
        if (input !== '1') return res.send(await invalidInput(session));
        try {
          const created = await createSchedule({
            userId: session.userId, actingUserId: session.userId, actor: `ivr:${session.userId}`,
            relayId: session.data.relay.id, createdVia: 'ivr',
            ...session.data.schedFields,
          });
          await logAction({ type: 'ivr', id: session.userId }, 'create', 'schedule', created.id, {
            after: { relay_id: session.data.relay.id, ...session.data.schedFields },
          });
        } catch {
          return res.send(await schedRestart(session));
        }
        await appendPath(session.callLogId, 'sched_saved');
        await finishCall(session.callLogId, 'schedule');
        return res.send(await mainMenu(session, await speak('ivr.sched_saved')));
      }

      default:
        return res.send(await invalidInput(session));
    }
  } catch (e) {
    next(e);
  }
});
