'use strict';

// A `topaz` object is Nest's internal representation of a Protect. The fields here
// are the ones we actually use; the bucket contains about sixty more, and most are
// factory testing and radio details that tell the user nothing.

// The status fields have three levels: 0 fine, 1 warning ("heads up"), 2 full
// alarm. Nest separates them because a warning gives a calm voice message while an
// alarm sounds the siren, and a flow that unlocks the front door should only fire
// on the latter.
const STATUS_OK = 0;
const STATUS_WARNING = 1;
const STATUS_EMERGENCY = 2;

// battery_health_state: 0 is fine, anything else means replace the battery.
const BATTERY_OK = 0;

// wired_or_battery: 0 = mains powered, 1 = battery powered. `line_power_present`
// says roughly the same, but is false on battery devices regardless of state, so
// we read both and let them confirm each other.
const WIRED = 0;

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Three outcomes, not two: true, false, and "Nest said nothing". The last one must
// not collapse to false: for a smoke alarm the difference between "no smoke" and
// "we do not know" is the whole point.
function bool(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

// Combines several component flags into one verdict. Flags Nest did not send do
// not count, and if it sent none of them, the answer is unknown, not passed.
function check(...flags) {
  const known = flags.filter((flag) => flag === true || flag === false);
  if (known.length === 0) return null;
  return known.every((flag) => flag === true);
}

// null in gives null out. The caller should then leave the capability untouched,
// not write "no alarm".
function isEmergency(status) {
  const parsed = num(status);
  // Greater than or equal, not equal. Should Nest one day introduce a level above 2,
  // an equality test would demote it from full alarm to warning, the wrong way to be
  // wrong.
  return parsed === null ? null : parsed >= STATUS_EMERGENCY;
}

// The warning flag is also true during a full alarm. A flow listening for
// "warning" wants to know that something is wrong, not only that it is a bit wrong.
function isWarning(status) {
  const parsed = num(status);
  return parsed === null ? null : parsed >= STATUS_WARNING;
}

// Seconds since epoch to ISO string. Nest uses seconds here and milliseconds in
// `object_timestamp`, so the two must not be mixed.
function secondsToIso(seconds) {
  const parsed = num(seconds);
  if (parsed === null || parsed <= 0) return null;
  return new Date(parsed * 1000).toISOString();
}

function msToIso(ms) {
  const parsed = num(ms);
  if (parsed === null || parsed <= 0) return null;
  return new Date(parsed).toISOString();
}

// Normalises a topaz bucket to what the app cares about. Pure functions all the
// way: the whole mapping can be tested against sample buckets without touching the
// network.
function parseTopaz(bucket) {
  const value = (bucket && bucket.value) || {};
  const objectKey = (bucket && bucket.object_key) || null;

  const wiredOrBattery = num(value.wired_or_battery);
  const linePower = value.line_power_present === true;
  const wired = wiredOrBattery === WIRED || linePower;

  return {
    // The serial number is the only field that follows the device through changes of
    // wifi, name and room. That is why it is the device's id in Homey.
    id: value.serial_number || null,
    objectKey,
    revision: num(bucket && bucket.object_revision),
    timestamp: num(bucket && bucket.object_timestamp),

    // When Nest last wrote a change about this device. Not the same as the Nest app's
    // "last checked" per sensor: those timestamps are not in the bucket at all. The
    // hourly check the alarm performs does not set a new timestamp unless a value
    // actually changed, so the field says how old the readings are at most, not that
    // they have been re-evaluated.
    reportedAt: msToIso(bucket && bucket.object_timestamp),

    name: value.description || null,
    model: value.model || null,
    softwareVersion: value.software_version || null,

    smoke: num(value.smoke_status),
    co: num(value.co_status),
    heat: num(value.heat_status),

    batteryHealth: num(value.battery_health_state),
    // Millivolts. No percentage math here, see toCapabilities().
    batteryMillivolt: num(value.battery_level),

    wired,
    linePowerPresent: linePower,

    // Home/Away is not set here. It is a HOUSE level signal (structure.away), not a
    // topaz field, so it comes from app.isHome() in device.js. `wired` above decides
    // whether the device gets the tile: Nest's Home/Away detection only uses
    // mains-powered alarms, so a battery-powered device should not carry it.

    hushed: bool(value.hushed_state),
    // Removed from the bracket.
    removedFromBase: bool(value.removed_from_base),

    lastManualTest: secondsToIso(value.latest_manual_test_end_utc_secs),
    lastManualTestCancelled: value.latest_manual_test_cancelled === true,

    // Nest has no "testing now" flag. It is derived from the test having started but
    // not ended: start > end. When it is done, end moves past start again. A cancelled
    // test sets them equal. If the fields are missing, we do not know, and then we say
    // nothing.
    manualTestActive: (num(value.latest_manual_test_start_utc_secs) === null
      || num(value.latest_manual_test_end_utc_secs) === null)
      ? null
      : num(value.latest_manual_test_start_utc_secs)
        > num(value.latest_manual_test_end_utc_secs),
    lastAudioSelfTest: secondsToIso(value.last_audio_self_test_end_utc_secs),
    replaceBy: secondsToIso(value.replace_by_date_utc_secs),

    wifiIp: value.wifi_ip_address || null,
    wifiMac: value.wifi_mac_address || null,
    structureId: value.structure_id || null,

    // The five checks the Nest app itself shows, assembled from the component tests.
    // Nest groups them this way in "Last checked", and they are far easier to
    // interpret grouped than as twelve individual flags.
    //
    // If Nest says nothing about a group, it becomes null. Without that an empty or
    // incomplete payload would report "all is well" on all five, because
    // `undefined !== false` is true, a reassurance made up from absence of data.
    checks: {
      sensors: check(
        value.component_smoke_test_passed,
        value.component_co_test_passed,
        value.component_temp_test_passed,
        value.component_hum_test_passed,
        value.component_als_test_passed,
        value.component_pir_test_passed,
      ),
      alarm: check(value.component_buzzer_test_passed),
      voice: check(value.component_speaker_test_passed),
      battery: num(value.battery_health_state) === null
        ? null
        : num(value.battery_health_state) === BATTERY_OK,
      wifi: check(value.component_wifi_test_passed),
    },

    // The factory tests are reported per component. `heat` and `us` are false on all
    // Topaz models we have seen, they simply lack those sensors, so they are kept out
    // of the health verdict to avoid false alarms.
    componentsHealthy: [
      value.component_smoke_test_passed,
      value.component_co_test_passed,
      value.component_wifi_test_passed,
      value.component_buzzer_test_passed,
      value.component_speaker_test_passed,
      value.component_pir_test_passed,
      value.component_temp_test_passed,
      value.component_hum_test_passed,
      value.component_als_test_passed,
      value.component_led_test_passed,
    ].every((passed) => passed !== false),
  };
}

// From normalised state to Homey capabilities. Separated from parseTopaz so that
// changes in which capabilities the driver offers do not touch the interpretation
// of the protocol.
// Only known values end up in the result. A capability missing here should be left
// untouched by the caller, so the previous known value stays instead of being
// overwritten with a reassuring untruth.
function toCapabilities(state) {
  const caps = {};
  const set = (name, value) => {
    if (value !== null && value !== undefined) caps[name] = value;
  };

  set('alarm_smoke', isEmergency(state.smoke));
  set('alarm_co', isEmergency(state.co));
  set('alarm_heat', isEmergency(state.heat));

  // The battery warning comes from Nest's own health verdict, not from voltage. The
  // device knows more about its own cells than a threshold we make up.
  set('alarm_battery', state.batteryHealth === null ? null : state.batteryHealth !== BATTERY_OK);

  // Removed from the bracket is the closest to a true tamper signal Protect gives.
  set('alarm_tamper', state.removedFromBase);

  // A press on the button on the alarm itself. It is the only way to prove the whole
  // chain without setting something on fire: the alarms only trip at Nest's level 2,
  // and a manual test does not set smoke_status.
  set('alarm_manual_test', state.manualTestActive);

  // Volts, not percent. Nest gives millivolts without saying what empty is, and a
  // made-up percentage scale would look precise without being so. The voltage can be
  // trended in Insights, and alarm_battery says when it is urgent.
  // Greater than zero, not just "present". A reported 0 mV is not a battery level,
  // it is a hole in the data, and entered into Insights it draws a plunge to the
  // bottom that never happened.
  if (state.batteryMillivolt > 0) {
    caps.measure_voltage = Math.round(state.batteryMillivolt) / 1000;
  }

  // Home/Away (presence) is not set here; see device.js, which reads app.isHome()
  // (structure.away). It is house level and does not belong in a per-alarm parse.

  return caps;
}

// Three-valued OR. One true makes the whole answer true even if the rest is
// unknown: an alarm is an alarm, and missing data from the room next door does not
// make it less real. No true, but something unknown, gives unknown: then we do not
// know whether it is quiet, and "quiet" is the only answer allowed to stop a flow.
function anyOf(values) {
  if (values.some((value) => value === true)) return true;
  if (values.length > 0 && values.every((value) => value === false)) return false;
  return null;
}

// Full alarm per hazard type for one device, plus "any" as a catch-all. The same
// three values as elsewhere: null means Nest has said nothing.
function alarms(state) {
  const smoke = isEmergency(state.smoke);
  const co = isEmergency(state.co);
  const heat = isEmergency(state.heat);

  // Google Home (Foyer) does not report heat. If we included it, "any" would be
  // unknown forever there, and "the alarm is over" would never fire after a real
  // alarm. So there only what is actually measured counts.
  const measured = state.source === 'foyer' ? [smoke, co] : [smoke, co, heat];

  return {
    smoke, co, heat, any: anyOf(measured),
  };
}

// The same verdict across all the alarms, for the "any alarm" cards. An empty list
// gives unknown, not quiet: no devices is lack of data, not proof that nothing is
// burning. Without this, a moment with no fetched buckets (a restart, a new
// sign-in) would look like the alarm had cleared.
function combinedAlarms(states) {
  const per = states.map((state) => alarms(state));
  const fold = (hazard) => anyOf(per.map((entry) => entry[hazard]));

  return {
    smoke: fold('smoke'), co: fold('co'), heat: fold('heat'), any: fold('any'),
  };
}

// The warning levels are outside the capabilities because Homey has no "almost
// alarm" of its own. They are exposed as flow triggers instead.
function warnings(state) {
  return {
    smoke: isWarning(state.smoke),
    co: isWarning(state.co),
    heat: isWarning(state.heat),
  };
}

module.exports = {
  STATUS_OK,
  STATUS_WARNING,
  STATUS_EMERGENCY,
  parseTopaz,
  toCapabilities,
  warnings,
  alarms,
  combinedAlarms,
  isEmergency,
  isWarning,
};
