// callbacks.dial_status / answer_secs: how an outbound "call the customer" ended, read
// from Yemot's BridgeCall log when the call is archived (ANSWER / BUSY / NOANSWER…, and
// how long the two sides actually talked). The recording is offered for playback only
// for a call that was answered and lasted at least 2 seconds — a ringing-only "recording"
// is noise. Additive and idempotent; code that predates this ignores the columns.
export async function migrate104(conn) {
  const [r] = await conn.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'callbacks' AND column_name = 'answer_secs'",
  );
  if (!r.length) await conn.query('ALTER TABLE callbacks ADD COLUMN dial_status VARCHAR(20) NULL, ADD COLUMN answer_secs INT NULL');
}
