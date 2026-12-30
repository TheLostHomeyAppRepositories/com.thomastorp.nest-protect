'use strict';

// Translates a Protect as Foyer describes it into the same state parseTopaz()
// gives, so the devices, the alarm cards and the "any alarm" logic work unchanged
// no matter which way the data came.
//
// Foyer knows less than the topaz bucket: smoke, CO, battery, expiry date and
// whether it is connected. Heat, "removed from the bracket", manual test, the
// component tests and early warning do not exist. They become null, and null
// means "untouched" throughout the app: the previous known value stays instead of
// being overwritten with "all is well".

const { STATUS_OK, STATUS_EMERGENCY } = require('./topaz');

// The values Google Home uses for SmokeLevel and CarbonMonoxideLevel. "high" is an
// alarm in both, as in Homebridge's interpretation; "low" and "medium" only exist
// for CO and are below the alarm limit.
const SMOKE_ALARM = ['smoke detected', 'high'];
const SMOKE_CLEAR = ['no smoke detected'];
const CO_ALARM = ['carbon monoxide detected', 'high'];
const CO_CLEAR = ['no carbon monoxide detected', 'low', 'medium'];

const BATTERY_LOW = ['low', 'critically_low'];
const BATTERY_FINE = ['full', 'high', 'medium'];

function isProtect(device) {
  return Boolean(device)
    && String(device.idType || '').startsWith('nest')
    && String(device.type || '').endsWith('SMOKE_DETECTOR');
}

// "DEVICE_18B4300000000001" -> "18B4300000000001", the same number that follows
// "topaz." in the home.nest.com buckets. That is the bridge between the two
// worlds.
function deviceKey(device) {
  const phx = (device.otherIds || []).find((entry) => entry.type === 'PHX');
  const raw = phx && phx.id ? String(phx.id) : null;
  return raw ? raw.replace(/^DEVICE_/, '') : null;
}

function level(value, alarm, clear) {
  if (alarm.includes(value)) return STATUS_EMERGENCY;
  if (clear.includes(value)) return STATUS_OK;
  return null;
}

function sensorStates(traits) {
  const list = (traits && traits.sensorState && traits.sensorState.currentSensorStateData) || [];
  const byName = {};
  for (const entry of Array.isArray(list) ? list : []) {
    if (entry && entry.name) byName[entry.name] = entry;
  }
  return byName;
}

function secondsToIso(value) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}

// serials: Map from device key (18B430...) to the serial number the Homey device
// has as its id. Saved while home.nest.com still answered. If the mapping is
// missing (a brand new installation after the shutdown), the key itself is used
// as the id.
function foyerState(device, traits, serials = new Map()) {
  const key = deviceKey(device);
  const sensors = sensorStates(traits);
  const smoke = sensors.SmokeLevel || {};
  const co = sensors.CarbonMonoxideLevel || {};
  const charging = (traits && traits.charging) || {};
  const status = (traits && traits.deviceStatus) || {};
  const energy = device.attributes && device.attributes.supportedEnergySources;

  const descriptive = charging.descriptiveCapacityRemaining;
  let batteryHealth = null;
  if (BATTERY_LOW.includes(descriptive)) batteryHealth = 1;
  else if (BATTERY_FINE.includes(descriptive)) batteryHealth = 0;

  const silence = [smoke.alarmSilenceState, co.alarmSilenceState];
  let hushed = null;
  if (silence.includes('SILENCED')) hushed = true;
  else if (silence.every((state) => state === 'DISALLOWED')) hushed = false;

  return {
    id: (key && serials.get(key)) || key,
    objectKey: key ? `topaz.${key}` : null,
    source: 'foyer',
    revision: null,
    timestamp: null,
    reportedAt: null,

    name: device.name || null,
    room: device.room || null,
    model: device.model || null,
    softwareVersion: device.softwareVersion || null,

    smoke: level(smoke.currentSensorState, SMOKE_ALARM, SMOKE_CLEAR),
    co: level(co.currentSensorState, CO_ALARM, CO_CLEAR),
    heat: null,

    batteryHealth,
    batteryMillivolt: null,
    batteryPercent: Number.isFinite(charging.capacityRemainingPercentage)
      ? Math.round(charging.capacityRemainingPercentage) : null,

    // Unknown if Foyer says nothing. The device must then not add or remove the Home
    // tile on a guess.
    wired: Array.isArray(energy) ? energy.includes('WIRE') : null,
    linePowerPresent: null,
    online: typeof status.online === 'boolean' ? status.online : null,

    hushed,
    removedFromBase: null,
    lastManualTest: null,
    lastManualTestCancelled: false,
    manualTestActive: null,
    lastAudioSelfTest: null,
    replaceBy: secondsToIso(device.attributes && device.attributes.expiryDate),

    wifiIp: null,
    wifiMac: null,
    structureId: null,

    checks: {
      sensors: null, alarm: null, voice: null, battery: batteryHealth === null ? null : batteryHealth === 0, wifi: null,
    },
    componentsHealthy: null,
  };
}

module.exports = {
  isProtect, deviceKey, foyerState,
};
