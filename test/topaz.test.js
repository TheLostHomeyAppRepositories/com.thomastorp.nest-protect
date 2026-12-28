'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  parseTopaz, toCapabilities, warnings, STATUS_WARNING, STATUS_EMERGENCY,
} = require('../lib/topaz');
const {
  WIRED_HALLWAY, BATTERY_KITCHEN, BATTERY_OFFICE, withStatus,
} = require('./fixtures');

test('reads identity and revision from a real bucket', () => {
  const state = parseTopaz(WIRED_HALLWAY);

  assert.strictEqual(state.id, '06CA01AC00000001');
  assert.strictEqual(state.objectKey, 'topaz.18B4300000000001');
  assert.strictEqual(state.revision, 644);
  assert.strictEqual(state.timestamp, 1786829886456);
  assert.strictEqual(state.name, 'Utenfor Soverom');
  assert.strictEqual(state.model, 'Topaz-2.7');
});

test('a negative revision is valid', () => {
  // The office one (Kontor) had -14474. The revision is a counter Nest rolls around, not a
  // count, so a sign check here would silence the device permanently.
  const state = parseTopaz(BATTERY_OFFICE);
  assert.strictEqual(state.revision, -14474);
});

test('a missing description gives null, not an empty string', () => {
  // The driver falls back to the room name when this is null. An empty string
  // would become a device name with no characters.
  assert.strictEqual(parseTopaz(BATTERY_OFFICE).name, null);
});

test('tells wired power from battery power', () => {
  assert.strictEqual(parseTopaz(WIRED_HALLWAY).wired, true);
  assert.strictEqual(parseTopaz(BATTERY_KITCHEN).wired, false);
  assert.strictEqual(parseTopaz(BATTERY_OFFICE).wired, false);
});

test('all well gives no alarms', () => {
  const caps = toCapabilities(parseTopaz(WIRED_HALLWAY));

  assert.strictEqual(caps.alarm_smoke, false);
  assert.strictEqual(caps.alarm_co, false);
  assert.strictEqual(caps.alarm_heat, false);
  assert.strictEqual(caps.alarm_battery, false);
  assert.strictEqual(caps.alarm_tamper, false);
});

test('a full alarm trips, a warning does not', () => {
  const emergency = toCapabilities(parseTopaz(
    withStatus(BATTERY_KITCHEN, { smoke_status: STATUS_EMERGENCY }),
  ));
  assert.strictEqual(emergency.alarm_smoke, true);

  // This is the whole reason to separate the levels: a "heads up" must not unlock
  // the front door.
  const warning = toCapabilities(parseTopaz(
    withStatus(BATTERY_KITCHEN, { smoke_status: STATUS_WARNING }),
  ));
  assert.strictEqual(warning.alarm_smoke, false);
});

test('the warning flag covers both warning and alarm', () => {
  const warned = warnings(parseTopaz(withStatus(BATTERY_KITCHEN, { co_status: STATUS_WARNING })));
  assert.strictEqual(warned.co, true);
  assert.strictEqual(warned.smoke, false);

  const alarmed = warnings(parseTopaz(withStatus(BATTERY_KITCHEN, { co_status: STATUS_EMERGENCY })));
  assert.strictEqual(alarmed.co, true);
});

test('an unknown warning level is unknown, not quiet', () => {
  // The listening device uses this to decide whether something changed. If
  // null were read as "quiet", the next real warning would look like a
  // transition that had already happened, or the reverse, be silenced.
  const unknown = warnings(parseTopaz({}));

  assert.strictEqual(unknown.smoke, null);
  assert.strictEqual(unknown.co, null);
  assert.strictEqual(unknown.heat, null);
});

test('CO and heat are mapped separately', () => {
  const caps = toCapabilities(parseTopaz(
    withStatus(BATTERY_KITCHEN, { co_status: STATUS_EMERGENCY, heat_status: STATUS_EMERGENCY }),
  ));

  assert.strictEqual(caps.alarm_co, true);
  assert.strictEqual(caps.alarm_heat, true);
  assert.strictEqual(caps.alarm_smoke, false);
});

test("the battery warning follows Nest's health assessment, not the voltage", () => {
  // Kontor (the office) has the lowest voltage of all seven, but Nest reports it healthy.
  const healthy = toCapabilities(parseTopaz(BATTERY_OFFICE));
  assert.strictEqual(healthy.alarm_battery, false);
  assert.strictEqual(healthy.measure_voltage, 5.031);

  const failing = toCapabilities(parseTopaz(
    withStatus(BATTERY_OFFICE, { battery_health_state: 1 }),
  ));
  assert.strictEqual(failing.alarm_battery, true);
});

test('voltage is given in volts', () => {
  assert.strictEqual(toCapabilities(parseTopaz(WIRED_HALLWAY)).measure_voltage, 5.257);
  assert.strictEqual(toCapabilities(parseTopaz(BATTERY_KITCHEN)).measure_voltage, 5.187);
});

test('Home/Away is not a topaz capability', () => {
  // presence is set from structure.away in device.js, not per detector here.
  // Neither home_away_input nor auto_away should produce the tile any more.
  assert.ok(!('presence' in toCapabilities(parseTopaz(WIRED_HALLWAY))));
  assert.ok(!('presence' in toCapabilities(parseTopaz(withStatus(WIRED_HALLWAY, { home_away_input: true })))));
  assert.ok(!('presence' in toCapabilities(parseTopaz(withStatus(WIRED_HALLWAY, { auto_away: false })))));
});

test('wired tells mains detectors from battery ones, to gate the Home tile', () => {
  // device.js only gives wired detectors the presence tile, since Nest only
  // uses them in the Home/Away decision.
  assert.strictEqual(parseTopaz(WIRED_HALLWAY).wired, true);
  assert.strictEqual(parseTopaz(BATTERY_KITCHEN).wired, false);
});

test('a manual test trips while it is running', () => {
  // Nest has no "testing now" flag. A test that has started but not
  // finished has a start after its end.
  const running = parseTopaz(withStatus(WIRED_HALLWAY, {
    latest_manual_test_start_utc_secs: 1785605700,
    latest_manual_test_end_utc_secs: 1785605613,
  }));
  assert.strictEqual(running.manualTestActive, true);
  assert.strictEqual(toCapabilities(running).alarm_manual_test, true);
});

test('a completed test does not trip', () => {
  const done = parseTopaz(WIRED_HALLWAY);
  assert.strictEqual(done.manualTestActive, false);
  assert.strictEqual(toCapabilities(done).alarm_manual_test, false);
});

test('a cancelled test counts as finished', () => {
  // The one outside the office (Utenfor Kontor) was like this: start and end equal,
  // cancelled true. Without the equality case that device would be stuck in test mode.
  const cancelled = parseTopaz(withStatus(WIRED_HALLWAY, {
    latest_manual_test_start_utc_secs: 1785672925,
    latest_manual_test_end_utc_secs: 1785672925,
    latest_manual_test_cancelled: true,
  }));
  assert.strictEqual(cancelled.manualTestActive, false);
  assert.strictEqual(cancelled.lastManualTestCancelled, true);
});

test('missing test fields give unknown, not "no test"', () => {
  // The Kontor bucket has none of the fields at all. Then we do not know whether a
  // test is running, and the capability must be left out so the previous value stays.
  assert.strictEqual(parseTopaz(BATTERY_OFFICE).manualTestActive, null);
  assert.ok(!('alarm_manual_test' in toCapabilities(parseTopaz({}))));
});

test('removed from the mounting plate gives a tamper alarm', () => {
  const caps = toCapabilities(parseTopaz(
    withStatus(WIRED_HALLWAY, { removed_from_base: true }),
  ));
  assert.strictEqual(caps.alarm_tamper, true);
});

test('a self-test without data is unknown, not passed', () => {
  // An empty payload used to report "all well" on all five, because
  // `undefined !== false` is true. It is the same class of bug as reporting
  // "no smoke" when we do not know.
  const { checks } = parseTopaz({});

  assert.strictEqual(checks.sensors, null);
  assert.strictEqual(checks.alarm, null);
  assert.strictEqual(checks.voice, null);
  assert.strictEqual(checks.battery, null);
  assert.strictEqual(checks.wifi, null);
});

test('a self-test with data reports passed and failed correctly', () => {
  const ok = parseTopaz(WIRED_HALLWAY).checks;
  assert.strictEqual(ok.sensors, true);
  assert.strictEqual(ok.alarm, true);
  assert.strictEqual(ok.battery, true);

  const bad = parseTopaz(withStatus(WIRED_HALLWAY, {
    component_buzzer_test_passed: false,
    battery_health_state: 1,
  })).checks;
  assert.strictEqual(bad.alarm, false);
  assert.strictEqual(bad.battery, false);
  assert.strictEqual(bad.sensors, true);
});

test('component health ignores sensors the model does not have', () => {
  // component_heat_test_passed and component_us_test_passed are false on all
  // seven devices. Include them, and the whole house is reported defective.
  assert.strictEqual(parseTopaz(WIRED_HALLWAY).componentsHealthy, true);

  const broken = parseTopaz(withStatus(WIRED_HALLWAY, { component_smoke_test_passed: false }));
  assert.strictEqual(broken.componentsHealthy, false);
});

test('dates are read as seconds, not milliseconds', () => {
  const state = parseTopaz(WIRED_HALLWAY);

  assert.strictEqual(state.replaceBy.slice(0, 4), '2027');
  assert.strictEqual(state.lastManualTest.slice(0, 7), '2026-08');
  assert.strictEqual(parseTopaz(BATTERY_KITCHEN).replaceBy.slice(0, 4), '2032');
});

test('missing fields give null instead of throwing', () => {
  const state = parseTopaz({});

  assert.strictEqual(state.id, null);
  assert.strictEqual(state.smoke, null);
  assert.strictEqual(state.replaceBy, null);
});

// This is the most important rule in the whole app. An empty or incomplete
// payload must never be able to write "no alarm" to Homey: a hole in the
// data would then look like a safe house.
test('unknown hazard status is not written as "no alarm"', () => {
  for (const caps of [
    toCapabilities(parseTopaz({})),
    toCapabilities(parseTopaz({ value: {} })),
    toCapabilities(parseTopaz({ value: { smoke_status: null, co_status: undefined } })),
    toCapabilities(parseTopaz({ value: { smoke_status: 'n/a' } })),
  ]) {
    assert.ok(!('alarm_smoke' in caps), 'alarm_smoke must be left out');
    assert.ok(!('alarm_co' in caps), 'alarm_co must be left out');
    assert.ok(!('alarm_heat' in caps), 'alarm_heat must be left out');
    assert.ok(!('alarm_battery' in caps), 'alarm_battery must be left out');
    assert.ok(!('alarm_tamper' in caps), 'alarm_tamper must be left out');
  }
});

test('a partial payload only touches what it actually says something about', () => {
  // Nest only sends what has changed. If a bucket arrives with smoke status and
  // nothing else, CO and heat must be left untouched instead of being reset.
  const caps = toCapabilities(parseTopaz({ value: { smoke_status: STATUS_EMERGENCY } }));

  assert.strictEqual(caps.alarm_smoke, true);
  assert.ok(!('alarm_co' in caps));
  assert.ok(!('alarm_heat' in caps));
});

test('a known quiet state is written as false', () => {
  // The counterpart: when Nest actually says 0, it must be false and not left out.
  const caps = toCapabilities(parseTopaz(WIRED_HALLWAY));

  assert.strictEqual(caps.alarm_smoke, false);
  assert.strictEqual(caps.alarm_co, false);
  assert.strictEqual(caps.alarm_heat, false);
});

test('an empty bucket gives no voltage instead of zero volts', () => {
  // measure_voltage 0 would draw a drop to the bottom in Insights.
  assert.ok(!('measure_voltage' in toCapabilities(parseTopaz({}))));
});
