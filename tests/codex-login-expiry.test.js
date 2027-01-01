'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const test = require('node:test');

test('abandoned Codex device login expires server-side and permits a fresh challenge', async (t) => {
  // The clock moves only when the test says so.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const originalSpawn = childProcess.spawn;
  const originalTimeout = process.env.CODEX_LOGIN_TIMEOUT_MS;
  const originalGrace = process.env.CODEX_TERMINATION_GRACE_MS;
  const killed = [];

  process.env.CODEX_LOGIN_TIMEOUT_MS = '50';
  process.env.CODEX_TERMINATION_GRACE_MS = '25';
  childProcess.spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal) => {
      killed.push(signal);
      if (signal === 'SIGKILL') child.emit('exit', null, signal);
      return true;
    };
    return child;
  };

  const servicePath = require.resolve('../dist/services/codexAuthService');
  delete require.cache[servicePath];
  const service = require(servicePath);
  t.after(async () => {
    const active = await service.login('chatgptDeviceCode');
    const cancelled = service.cancel(active.loginId);
    t.mock.timers.tick(25);
    await cancelled;
    childProcess.spawn = originalSpawn;
    if (originalTimeout === undefined) delete process.env.CODEX_LOGIN_TIMEOUT_MS;
    else process.env.CODEX_LOGIN_TIMEOUT_MS = originalTimeout;
    if (originalGrace === undefined) delete process.env.CODEX_TERMINATION_GRACE_MS;
    else process.env.CODEX_TERMINATION_GRACE_MS = originalGrace;
    delete require.cache[servicePath];
  });

  const first = await service.login('chatgptDeviceCode');
  t.mock.timers.tick(49);
  assert.deepEqual(killed, []);
  t.mock.timers.tick(1);
  assert.deepEqual(killed, ['SIGTERM']);

  const whileTerminating = await service.login('chatgptDeviceCode');
  assert.equal(whileTerminating.loginId, first.loginId);
  assert.equal(whileTerminating.completed, false);

  t.mock.timers.tick(25);

  assert.deepEqual(service.loginStatus(first.loginId), {
    loginId: first.loginId,
    completed: true,
    cancelled: true,
    output: '',
    error: 'ChatGPT device sign-in expired. Start a new sign-in.',
    startedAt: first.startedAt
  });
  assert.deepEqual(killed, ['SIGTERM', 'SIGKILL']);

  const second = await service.login('chatgptDeviceCode');
  assert.notEqual(second.loginId, first.loginId);
  assert.equal(second.completed, false);
});
