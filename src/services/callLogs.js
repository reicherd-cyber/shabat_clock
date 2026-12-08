import { query } from '../db/pool.js';

export async function startCall(yemotCallId, phone) {
  const res = await query(
    'INSERT INTO call_logs (yemot_call_id, phone, started_at) VALUES (?,?,UTC_TIMESTAMP())',
    [yemotCallId, phone],
  );
  return res.insertId;
}

export async function setCallUser(callId, userId) {
  await query('UPDATE call_logs SET user_id = ? WHERE id = ?', [userId, callId]);
}

// menu_path is appended on every step regardless of session state [D16].
export async function appendPath(callId, step) {
  await query(
    "UPDATE call_logs SET menu_path = CONCAT(LEFT(CONCAT(menu_path, IF(menu_path='','','>'), ?), 255)) WHERE id = ?",
    [step, callId],
  );
}

// Closing the log is bookkeeping: it must never break the call it describes (an
// outcome the column did not know once ended calls on a server error). If the
// outcome cannot be written, the call is still closed, without one.
export async function finishCall(callId, outcome) {
  const close = (o) => query(
    'UPDATE call_logs SET outcome = COALESCE(?, outcome), ended_at = UTC_TIMESTAMP() WHERE id = ? AND ended_at IS NULL',
    [o, callId],
  );
  try {
    await close(outcome);
  } catch (e) {
    console.error(`call log ${callId}: outcome '${outcome}' not saved (${e.message})`);
    await close(null).catch((e2) => console.error(`call log ${callId}: not closed (${e2.message})`));
  }
}
