'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Module = require('module');

const {
  STALE_AFTER_MS, isSensorBucket, parseKryptonite, isStale, ageMinutes,
} = require('../lib/kryptonite');

// The field names are the ones ha-nest-protect reads. None of us has such a sensor, so
// this is the closest we get to a real bucket until the test user reports back.
const NOW = Date.parse('2026-12-10T12:00:00Z');
const sensorBucket = (value = {}, key = 'kryptonite.18B430ABCDEF') => ({
  object_key: key,
  object_revision: 7,
  object_timestamp: NOW,
  value: {
    serial_number: '22AA01AC1234ABCD',
    description: 'Soverom',
    where_id: 'where-bedroom',
    model: 'T1',
    current_temperature: 21.4567,
    battery_level: 87,
    last_updated_at: (NOW - 5 * 60 * 1000) / 1000,
    ...value,
  },
});

// ---- the parser ----

test('reads temperature, battery and last report', () => {
  const state = parseKryptonite(sensorBucket());
  assert.equal(state.id, '22AA01AC1234ABCD');
  assert.equal(state.temperature, 21.46);
  assert.equal(state.battery, 87);
  assert.equal(state.lastUpdatedAt, '2026-12-10T11:55:00.000Z');
  assert.equal(state.name, 'Soverom');
});

test('without a serial number the object key is used as id', () => {
  const state = parseKryptonite(sensorBucket({ serial_number: undefined }));
  assert.equal(state.id, '18B430ABCDEF');
});

test('missing fields become unknown, not zero degrees', () => {
  const state = parseKryptonite(sensorBucket({
    current_temperature: undefined, battery_level: null, last_updated_at: '',
  }));
  assert.equal(state.temperature, null);
  assert.equal(state.battery, null);
  assert.equal(state.lastUpdatedAt, null);
});

test('the battery is clamped to 0–100', () => {
  assert.equal(parseKryptonite(sensorBucket({ battery_level: 140 })).battery, 100);
  assert.equal(parseKryptonite(sensorBucket({ battery_level: -3 })).battery, 0);
});

test('only kryptonite buckets count as sensors', () => {
  assert.equal(isSensorBucket(sensorBucket()), true);
  assert.equal(isSensorBucket({ object_key: 'topaz.123' }), false);
  assert.equal(isSensorBucket({}), false);
});

test('a fresh reading is not stale, one older than the limit is', () => {
  const fresh = parseKryptonite(sensorBucket());
  assert.equal(isStale(fresh, NOW), false);
  assert.equal(ageMinutes(fresh, NOW), 5);

  const old = parseKryptonite(sensorBucket({ last_updated_at: (NOW - STALE_AFTER_MS - 60000) / 1000 }));
  assert.equal(isStale(old, NOW), true);
});

test('an unknown report time does not make the sensor stale', () => {
  const state = parseKryptonite(sensorBucket({ last_updated_at: undefined }));
  assert.equal(isStale(state, NOW), null);
});

// ---- the app: the sensors are kept apart from the detectors ----

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {}, Device: class {}, Driver: class {} };
  return originalLoad.call(this, request, ...rest);
};
const NestProtectApp = require('../app');
const SensorDevice = require('../drivers/temperature_sensor/device');
Module._load = originalLoad;

function makeApp() {
  const app = new NestProtectApp();
  app.homey = { setTimeout: () => 0, clearTimeout() {} };
  app.protect = new EventEmitter();
  app.log = () => {};
  app.error = () => {};
  app._buckets = [];
  app._sensorBuckets = [];
  app._states = new Map();
  app._sensorStates = new Map();
  app._whereMap = new Map([['where-bedroom', 'Bedroom']]);
  app._structure = null;
  app._away = null;
  app._anyAlarms = null;
  app._reauths = 0;
  app._anyStarted = { trigger: async () => {} };
  app._anyStopped = { trigger: async () => {} };
  return app;
}

test('a sensor change publishes sensors, not detectors', async () => {
  const app = makeApp();
  const events = [];
  app.protect.on('states', () => events.push('states'));
  app.protect.on('sensors', (sensors) => events.push(['sensors', sensors.size]));

  const client = {
    subscribe: async () => ({ buckets: [sensorBucket()] }),
  };
  await app._listen(client);

  assert.deepEqual(events, [['sensors', 1]]);
  const [entry] = app.sensors().values();
  assert.equal(entry.label, 'Bedroom (Soverom)');
  assert.equal(app.states().size, 0, 'the sensor must never end up among the detectors');
});

test('the sensor buckets are part of what the subscribe listens to', async () => {
  const app = makeApp();
  app._sensorBuckets = [sensorBucket()];
  let watched = null;
  await app._listen({
    subscribe: async (objects) => { watched = objects; return { buckets: [] }; },
  });
  assert.deepEqual(watched.map((o) => o.object_key), ['kryptonite.18B430ABCDEF']);
});

test('a partial sensor update keeps the fields it did not send', async () => {
  const app = makeApp();
  app._sensorBuckets = [sensorBucket()];
  await app._listen({
    subscribe: async () => ({
      buckets: [{ object_key: 'kryptonite.18B430ABCDEF', object_revision: 8, value: { current_temperature: 19 } }],
    }),
  });
  const [entry] = app.sensors().values();
  assert.equal(entry.state.temperature, 19);
  assert.equal(entry.state.battery, 87);
});

// ---- the device ----

function makeDevice(app, id = '22AA01AC1234ABCD') {
  const device = new SensorDevice();
  const values = {};
  device.available = true;
  device.unavailableReason = null;
  device.settings = {};
  device.fired = [];
  device.homey = {
    app,
    __: (key) => key,
    setInterval: (fn) => { device.tick = fn; return 1; },
    clearInterval() {},
    flow: {
      getDeviceTriggerCard: (card) => ({
        trigger: async (dev, tokens) => { device.fired.push([card, tokens]); },
      }),
    },
    i18n: { getLanguage: () => 'en' },
    clock: { getTimezone: () => 'Europe/Oslo' },
  };
  device.getData = () => ({ id });
  device.getName = () => 'Bedroom';
  device.log = () => {};
  device.error = () => {};
  device.setCapabilityValue = async (cap, value) => { values[cap] = value; };
  device.setAvailable = async () => { device.available = true; device.unavailableReason = null; };
  device.setUnavailable = async (reason) => { device.available = false; device.unavailableReason = reason; };
  device.getAvailable = () => device.available;
  device.getSetting = (key) => device.settings[key];
  device.setSettings = async (s) => Object.assign(device.settings, s);
  device.values = values;
  return device;
}

function sensorMap(bucket) {
  const state = parseKryptonite(bucket);
  return new Map([[state.id, { state, label: 'Bedroom' }]]);
}

test('the device writes temperature and battery from a fresh reading', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const fresh = sensorBucket({ last_updated_at: Date.now() / 1000 });
  app._sensorStates = sensorMap(fresh);

  const device = makeDevice(app);
  await device.onInit();
  await device._chain;

  assert.equal(device.values.measure_temperature, 21.46);
  assert.equal(device.values.measure_battery, 87);
  assert.equal(device.available, true);
  assert.equal(device.settings.serial, '22AA01AC1234ABCD');
});

test('a stale reading makes the device unavailable', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const old = sensorBucket({ last_updated_at: (Date.now() - STALE_AFTER_MS - 60000) / 1000 });
  app._sensorStates = sensorMap(old);

  const device = makeDevice(app);
  await device.onInit();
  await device._chain;

  assert.equal(device.available, false);
  assert.equal(device.unavailableReason, 'error.sensorStale');
});

test('a sensor that disappears from the account becomes unavailable', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  const device = makeDevice(app);
  await device.onInit();
  app.protect.emit('sensors', new Map());
  await device._chain;

  assert.equal(device.available, false);
  assert.equal(device.unavailableReason, 'error.deviceGone');
});

test('lost connection and back makes the device available again', async () => {
  const app = makeApp();
  app.devicesOnline = () => true;
  app._sensorStates = sensorMap(sensorBucket({ last_updated_at: Date.now() / 1000 }));
  const device = makeDevice(app);
  await device.onInit();

  app.protect.emit('connection', false);
  await device._chain;
  assert.equal(device.unavailableReason, 'error.disconnected');

  app.protect.emit('connection', true);
  await device._chain;
  assert.equal(device.available, true);
});

// ---- the flow cards ----

const freshMap = () => sensorMap(sensorBucket({ last_updated_at: Date.now() / 1000 }));
const staleMap = () => sensorMap(sensorBucket({ last_updated_at: (Date.now() - STALE_AFTER_MS - 60000) / 1000 }));

async function onlineDevice(app, initial) {
  app.devicesOnline = () => true;
  app._sensorStates = initial;
  const device = makeDevice(app);
  await device.onInit();
  await device._chain;
  return device;
}

test('a sensor that dies while the app is running fires "stopped reporting" once', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());

  // The same reading, but now older than the limit: this is what a dead sensor looks like.
  device._state = staleMap().values().next().value.state;
  device.tick();
  await device._chain;
  device.tick();
  await device._chain;

  assert.deepEqual(device.fired.map(([card]) => card), ['sensor_stopped_reporting']);
  assert.equal(device.isReporting(), false);
});

test('a new reading after silence fires "reporting again"', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());
  device._state = staleMap().values().next().value.state;
  device.tick();
  await device._chain;

  app.protect.emit('sensors', freshMap());
  await device._chain;

  assert.deepEqual(device.fired.map(([card]) => card), ['sensor_stopped_reporting', 'sensor_reporting_again']);
  assert.equal(device.available, true);
});

test('a sensor that was already dead at startup fires nothing', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, staleMap());
  device.tick();
  await device._chain;

  assert.deepEqual(device.fired, []);
  assert.equal(device.available, false);
});

test('a long outage towards Nest fires no card for a sensor that never stopped', async () => {
  const app = makeApp();
  const device = await onlineDevice(app, freshMap());

  app.protect.emit('connection', false);
  await device._chain;
  // After the outage the stored reading is old because we have not heard from
  // Nest, not because the sensor is dead.
  device._state = staleMap().values().next().value.state;
  app.protect.emit('connection', true);
  await device._chain;
  app.protect.emit('sensors', freshMap());
  await device._chain;

  assert.deepEqual(device.fired, []);
  assert.equal(device.available, true);
});

test('the temperature condition compares the last reading and never answers null', () => {
  const app = makeApp();
  const listeners = {};
  app.homey.flow = {
    getTriggerCard: () => ({ registerRunListener() {}, trigger: async () => {} }),
    getDeviceTriggerCard: () => ({ registerRunListener() {}, trigger: async () => {} }),
    getConditionCard: (id) => ({ registerRunListener(fn) { listeners[id] = fn; } }),
    getActionCard: () => ({ registerRunListener() {} }),
  };
  app.registerFlowCards();

  const deviceWith = (value) => ({ getCapabilityValue: () => value });
  const above = listeners.sensor_temperature_above;
  assert.equal(above({ device: deviceWith(21.5), threshold: 21 }), true);
  assert.equal(above({ device: deviceWith(21), threshold: 21 }), false);
  assert.equal(above({ device: deviceWith(null), threshold: -50 }), false);

  const reporting = listeners.sensor_is_reporting;
  assert.equal(reporting({ device: { isReporting: () => true } }), true);
});
