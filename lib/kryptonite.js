'use strict';

// A `kryptonite` object is Nest's internal name for the Nest Temperature Sensor,
// the small battery-powered sensor that reports to a Nest thermostat. It arrives
// over the same connection as the alarms, just in its own bucket type. ha-nest-
// protect reads the same three fields: temperature, battery and when the sensor
// last checked in.
//
// None of the developers has such a sensor. The field names are taken from
// ha-nest-protect, and everything here is therefore written to tolerate a missing
// field.

// How old a measurement can get before the sensor counts as dead. Nest keeps
// serving the last temperature after the sensor has stopped reporting, for
// instance on a flat battery, and then Homey would show a frozen value as if it
// were fresh. The limit is generous for now: we do not yet know whether Nest
// updates the timestamp when the temperature holds still, and a sensor that blinks
// unavailable in a room with a steady temperature is worse than one that reports
// its death a little late. The test version logs the age, so the number can be
// tightened.
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isSensorBucket(bucket) {
  return String((bucket && bucket.object_key) || '').startsWith('kryptonite.');
}

function parseKryptonite(bucket) {
  const value = (bucket && bucket.value) || {};
  const objectKey = (bucket && bucket.object_key) || null;

  const temperature = num(value.current_temperature);
  const battery = num(value.battery_level);
  // Seconds at Nest, milliseconds here.
  const lastUpdated = num(value.last_updated_at);

  return {
    // The serial number if Nest sends it, otherwise the object key. Both follow the
    // sensor, but only the serial number survives it being removed and added again in
    // the Nest app.
    id: value.serial_number || (objectKey ? objectKey.replace(/^kryptonite\./, '') : null),
    objectKey,
    name: value.description || null,
    model: value.model || null,

    // Two decimals, like ha-nest-protect. Nest sends more, but the sensor is not that
    // accurate, and Homey shows one anyway.
    temperature: temperature === null ? null : Math.round(temperature * 100) / 100,
    // Percent directly from Nest, unlike the alarms, which send millivolts. Clamped to
    // 0–100 in case of a deviation.
    battery: battery === null ? null : Math.min(100, Math.max(0, Math.round(battery))),
    lastUpdatedAt: lastUpdated === null ? null : new Date(lastUpdated * 1000).toISOString(),
  };
}

// true when the measurement is too old to trust, false when it is fresh, and null
// when Nest has not said when it arrived. Unknown must not make the sensor
// unavailable: that would hit every sensor if the field disappeared one day.
function isStale(state, now = Date.now()) {
  if (!state || !state.lastUpdatedAt) return null;
  return now - Date.parse(state.lastUpdatedAt) > STALE_AFTER_MS;
}

// Minutes since the sensor last checked in, for the log. The test version needs
// this to find out how often a sensor actually reports.
function ageMinutes(state, now = Date.now()) {
  if (!state || !state.lastUpdatedAt) return null;
  return Math.round((now - Date.parse(state.lastUpdatedAt)) / 60000);
}

module.exports = {
  STALE_AFTER_MS, isSensorBucket, parseKryptonite, isStale, ageMinutes,
};
