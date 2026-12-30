'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { mergeBuckets, subscribeObjects } = require('../lib/nest-client');
const { parseTopaz, toCapabilities } = require('../lib/topaz');
const { WIRED_HALLWAY, BATTERY_KITCHEN } = require('./fixtures');

test('buckets we got no answer about are kept', () => {
  // Nest only answers with what has changed. Without merging, the other
  // detectors would vanish from the state on every single update.
  const merged = mergeBuckets([WIRED_HALLWAY, BATTERY_KITCHEN], [
    { ...WIRED_HALLWAY, object_revision: 999 },
  ]);

  assert.strictEqual(merged.length, 2);
  assert.ok(merged.some((b) => b.object_key === BATTERY_KITCHEN.object_key));
});

test('a partial bucket does not remove fields we already knew', () => {
  // This is the dangerous variant: if an update arrives with only the
  // battery level, a plain replacement would leave a bucket without smoke_status.
  // It reads as unknown, and a live alarm would vanish from Homey.
  const partial = {
    object_key: WIRED_HALLWAY.object_key,
    object_revision: 700,
    object_timestamp: 1786499999999,
    value: { battery_level: 5100 },
  };

  const [merged] = mergeBuckets([WIRED_HALLWAY], [partial]);
  const caps = toCapabilities(parseTopaz(merged));

  assert.strictEqual(merged.value.battery_level, 5100, 'the new value must apply');
  assert.strictEqual(merged.value.smoke_status, 0, 'the old value must survive');
  assert.strictEqual(merged.object_revision, 700, 'the revision must be updated');
  assert.strictEqual(caps.alarm_smoke, false);
  assert.strictEqual(caps.measure_voltage, 5.1);
});

test('a partial bucket can raise an alarm without touching the rest', () => {
  const partial = {
    object_key: WIRED_HALLWAY.object_key,
    object_revision: 701,
    object_timestamp: 1786500000000,
    value: { smoke_status: 2 },
  };

  const [merged] = mergeBuckets([WIRED_HALLWAY], [partial]);
  const caps = toCapabilities(parseTopaz(merged));

  assert.strictEqual(caps.alarm_smoke, true);
  assert.strictEqual(caps.alarm_co, false, 'CO must keep its known value');
  assert.strictEqual(merged.value.serial_number, WIRED_HALLWAY.value.serial_number);
});

test('an unknown bucket is added', () => {
  const merged = mergeBuckets([WIRED_HALLWAY], [BATTERY_KITCHEN]);
  assert.strictEqual(merged.length, 2);
});

test('subscribe sends all three fields Nest requires', () => {
  // If timestamp is left out, Nest answers immediately with everything, and the loop spins hot.
  const [obj] = subscribeObjects([WIRED_HALLWAY]);

  assert.deepStrictEqual(Object.keys(obj).sort(), [
    'object_key', 'object_revision', 'object_timestamp',
  ]);
  assert.strictEqual(obj.object_revision, WIRED_HALLWAY.object_revision);
});
