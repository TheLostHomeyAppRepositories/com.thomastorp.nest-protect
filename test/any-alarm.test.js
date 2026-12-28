'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { alarms, combinedAlarms } = require('../lib/topaz');

// The status fields have three levels: 0 ok, 1 warning, 2 full alarm. Only 2 is an alarm.
const at = (smoke, co = 0, heat = 0) => ({ smoke, co, heat });

test('alarm only on full alarm, not on warning', () => {
  assert.equal(alarms(at(2)).smoke, true);
  assert.equal(alarms(at(1)).smoke, false);
  assert.equal(alarms(at(0)).smoke, false);
});

test('any combines the three hazard types', () => {
  assert.equal(alarms({ smoke: 0, co: 2, heat: 0 }).any, true);
  assert.equal(alarms({ smoke: 0, co: 0, heat: 0 }).any, false);
});

test('one device in alarm puts the whole house in alarm', () => {
  const state = combinedAlarms([at(0), at(2), at(0)]);
  assert.equal(state.smoke, true);
  assert.equal(state.any, true);
});

test('all quiet gives quiet', () => {
  const state = combinedAlarms([at(0), at(0)]);
  assert.equal(state.smoke, false);
  assert.equal(state.any, false);
});

// The most dangerous case: one wailing detector and one we have not heard from
// must not become "quiet" and stop the flow that handles the fire.
test('unknown next to an alarm is still an alarm', () => {
  const state = combinedAlarms([at(2), at(null)]);
  assert.equal(state.smoke, true);
});

// And the reverse: with no alarm but a hole in the data, we do not know whether
// it is quiet. Only a certain "quiet" may trigger the all-clear.
test('unknown without an alarm gives unknown, not quiet', () => {
  const state = combinedAlarms([at(0), at(null)]);
  assert.equal(state.smoke, null);
});

// No devices is a lack of data, not proof that nothing is burning. Without
// this a restart or a new sign-in would look like the alarm had ceased.
test('an empty list gives unknown, not quiet', () => {
  const state = combinedAlarms([]);
  assert.equal(state.smoke, null);
  assert.equal(state.any, null);
});
