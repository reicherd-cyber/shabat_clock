import test from 'node:test';
import assert from 'node:assert/strict';
import { sandboxConfig, emailIn, phoneIn, deviceIn, isReadOnlyRpc, initSandbox, sandboxOn, emailAllowed, phoneAllowed, assertDeviceCommand } from '../src/config/sandbox.js';

test('sandbox allow-lists: emails, phones (any format of the same number) and device MACs', () => {
  const cfg = sandboxConfig({ SANDBOX_EMAILS: ' Me@Example.com ,b@x.co.il', SANDBOX_PHONES: '050-123-4567, +972587654321', SANDBOX_DEVICES: 'A8:03:2A:B1:23:45, c82b96aabbcc' });
  assert.equal(emailIn(cfg, 'me@example.com'), true);
  assert.equal(emailIn(cfg, 'customer@gmail.com'), false);
  assert.equal(phoneIn(cfg, '0501234567'), true);
  assert.equal(phoneIn(cfg, '972501234567'), true);
  assert.equal(phoneIn(cfg, '0587654321'), true);
  assert.equal(phoneIn(cfg, '0501234568'), false);
  assert.equal(phoneIn(cfg, ''), false);
  assert.equal(deviceIn(cfg, 'a8032ab12345'), true);
  assert.equal(deviceIn(cfg, 'C82B96AABBCC'), true);
  assert.equal(deviceIn(cfg, 'ffffffffffff'), false);
  assert.equal(deviceIn(cfg, null), false);
});

test('sandbox: empty lists allow nobody', () => {
  const cfg = sandboxConfig({});
  assert.equal(cfg.forced, false);
  assert.equal(emailIn(cfg, 'a@b.c'), false);
  assert.equal(phoneIn(cfg, '0501234567'), false);
  assert.equal(deviceIn(cfg, 'a8032ab12345'), false);
});

test('sandbox: reads pass, anything that changes a unit needs the allow-list', () => {
  for (const m of ['Switch.GetStatus', 'Shelly.GetDeviceInfo', 'Wifi.GetConfig', 'Schedule.List', 'Shelly.CheckForUpdate', 'Wifi.Scan', 'Shelly.ListMethods']) assert.equal(isReadOnlyRpc(m), true, m);
  for (const m of ['Switch.Set', 'Switch.SetConfig', 'Shelly.Update', 'Shelly.Reboot', 'Schedule.Create', 'Schedule.DeleteAll', 'Wifi.SetConfig', 'Shelly.FactoryReset', 'cmd', '']) assert.equal(isReadOnlyRpc(m), false, m);
});

test('sandbox: off by default; the copy stamp turns it on; production refuses a stamped database', async () => {
  assert.equal(sandboxOn(), false);
  assert.equal(emailAllowed('customer@gmail.com'), true); // off → nothing is filtered
  assert.doesNotThrow(() => assertDeviceCommand('ffffffffffff', 'Switch.Set'));

  await initSandbox(async () => '', { nodeEnv: 'production' }); // a real production database: no stamp
  assert.equal(sandboxOn(), false);

  await assert.rejects(() => initSandbox(async () => '2026-12-02T03:10:00Z', { nodeEnv: 'production' }), /COPY of production/);

  await initSandbox(async () => '2026-12-02T03:10:00Z', { nodeEnv: 'staging' });
  assert.equal(sandboxOn(), true);
  assert.equal(emailAllowed('customer@gmail.com'), false);
  assert.equal(phoneAllowed('0501234567'), false);
  assert.throws(() => assertDeviceCommand('ffffffffffff', 'Switch.Set'), /sandbox/);
  assert.doesNotThrow(() => assertDeviceCommand('ffffffffffff', 'Switch.GetStatus'));
});
