import { env } from './config/env.js';
import { createApp } from './app.js';
import { migrate } from './db/migrate.js';
import { connectMqtt } from './mqtt/client.js';
import { startScheduler } from './scheduler/tick.js';
import { startHealthMonitor } from './monitor/health.js';
import { startGuardian } from './monitor/guardian.js';
import { initSandbox, SANDBOX_MARKER } from './config/sandbox.js';
import { query } from './db/pool.js';

const app = createApp();

migrate()
  // Is this database a copy of production? Decided BEFORE anything can send a
  // command, an email or a call (and a production server refuses to run on a copy).
  .then(() => initSandbox(async () => (await query('SELECT setting_value FROM settings WHERE setting_key = ?', [SANDBOX_MARKER]))[0]?.setting_value))
  .then(() => {
    connectMqtt();
    startScheduler();
    startHealthMonitor();
    startGuardian();
    app.listen(env.port, () => console.log(`shabat-clock listening on :${env.port}`));
  })
  .catch((e) => {
    console.error('Startup failed:', e);
    process.exit(1);
  });
