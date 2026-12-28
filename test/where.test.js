'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { buildWhereMap, deviceLabel, whereIdOf } = require('../lib/where');
const { parseTopaz } = require('../lib/topaz');
const { WIRED_HALLWAY, BATTERY_OFFICE, WHERE_BUCKET } = require('./fixtures');

test('builds a lookup from the where bucket', () => {
  const map = buildWhereMap([WHERE_BUCKET]);

  assert.strictEqual(map.get('aaaaaaaa-0001-0001-0001-000000000001'), 'Kontor');
  assert.strictEqual(map.get('00000000-0000-0000-0000-000100000002'), 'Hallway');
  assert.strictEqual(map.get('aaaaaaaa-0001-0001-0001-000000000002'), 'Teknisk rom');
});

test('buckets that are not where are skipped', () => {
  assert.strictEqual(buildWhereMap([WIRED_HALLWAY]).size, 0);
  assert.strictEqual(buildWhereMap([]).size, 0);
});

test('room and custom name are combined', () => {
  // Two detectors are both in "Hallway". Without the custom name they would be
  // impossible to tell apart in the device list.
  const state = parseTopaz(WIRED_HALLWAY);
  const map = buildWhereMap([WHERE_BUCKET]);

  assert.strictEqual(
    deviceLabel(state, map, whereIdOf(WIRED_HALLWAY)),
    'Hallway (Utenfor Soverom)',
  );
});

test('a device without a custom name gets the room name', () => {
  // This is the case for three of the seven. Before this lookup they were named
  // after their serial number.
  const state = parseTopaz(BATTERY_OFFICE);
  const map = buildWhereMap([WHERE_BUCKET]);

  assert.strictEqual(state.name, null);
  assert.strictEqual(deviceLabel(state, map, whereIdOf(BATTERY_OFFICE)), 'Kontor');
});

test('identical room and custom name is not repeated', () => {
  const map = buildWhereMap([WHERE_BUCKET]);
  const state = { name: 'Kontor', id: 'X' };

  assert.strictEqual(
    deviceLabel(state, map, 'aaaaaaaa-0001-0001-0001-000000000001'),
    'Kontor',
  );
});

test('an unknown room falls back to the custom name, then the serial number', () => {
  const map = buildWhereMap([WHERE_BUCKET]);

  assert.strictEqual(deviceLabel({ name: 'Loft', id: 'X' }, map, 'does-not-exist'), 'Loft');
  assert.strictEqual(deviceLabel({ name: null, id: 'X' }, map, 'does-not-exist'), 'X');
  assert.strictEqual(deviceLabel({}, map, null), 'Nest Protect');
});
