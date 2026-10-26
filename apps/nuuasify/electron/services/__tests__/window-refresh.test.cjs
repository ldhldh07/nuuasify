const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowRefresh } = require('../window-refresh.cjs');

test('opening joins pending refresh and refreshes again after completion', async () => {
  const calls = [];
  const refresh = createWindowRefresh({
    notifications: { async refresh() { calls.push('notifications'); } },
    work: { start() { calls.push('start'); }, async refresh(options) { calls.push(options); } },
    onError: error => { throw error; },
  });
  const first = refresh();
  assert.equal(refresh(), first);
  await first;
  assert.deepEqual(calls, ['notifications', 'start', { minAgeMs: 0 }]);
  await refresh();
  assert.equal(calls.length, 6);
});

test('failure is reported and a later open can retry', async () => {
  const errors = [];
  const refresh = createWindowRefresh({
    notifications: { async refresh() { throw Error('offline'); } },
    work: { start() { assert.fail('must wait for notifications'); } },
    onError: error => errors.push(error.message),
  });
  await refresh(); await refresh();
  assert.deepEqual(errors, ['offline', 'offline']);
});
