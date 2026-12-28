'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Module = require('module');

const wire = require('../lib/protowire');
const {
  parseHomeGraph, parseTraits, homeGraphRequest, traitsRequest,
  homeGraphJspb, traitsJspb, FoyerClient, FoyerError, webCall, webErrorMessage,
} = require('../lib/foyer');
const { isProtect, deviceKey, foyerState } = require('../lib/foyer-protect');
const { toCapabilities, alarms, STATUS_EMERGENCY } = require('../lib/topaz');

// The responses are built here field by field from foyer.proto. The shape is the same as
// a real GetHomeGraph and GetTraits against an account with seven Protects gave on
// 12.12.2026, but without real names, ids or address.

const s = wire.encodeString;
const m = wire.encodeMessage;
const v = wire.encodeVarint;
const double = (field, value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value, 0);
  return Buffer.concat([Buffer.from([(field << 3) | 1]), bytes]);
};

// google.protobuf.Struct with strings and lists of strings.
const structField = (name, value) => m(1, [
  s(1, name),
  m(2, [Array.isArray(value) ? m(6, value.map((item) => m(1, [s(3, item)]))) : s(3, value)]),
]);

const protectDevice = ({
  uuid, name, phx, wired = false, expiry = '1976857200',
}) => [
  m(1, [s(1, uuid), m(2, [s(1, 'nest-home-assistant-prod'), s(2, `z.2.2.${uuid}`)])]),
  s(4, name),
  s(6, 'action.devices.types.SMOKE_DETECTOR'),
  s(7, 'action.devices.traits.SensorState'),
  m(17, [s(1, 'NEST'), s(2, 'Nest Protect'), s(4, '5.0rc38')]),
  m(20, [
    structField('expiryDate', expiry),
    structField('supportedEnergySources', wired ? ['WIRE', 'BATTERY'] : ['BATTERY']),
  ]),
  m(39, [m(1, [s(1, 'PHX'), s(2, `DEVICE_${phx}`)])]),
];

// A Homey device shared with Google: same type family, but not Nest.
const sharedHomeyDevice = [
  m(1, [s(1, 'homey-1'), m(2, [s(1, 'athom-cloud-assistant-devices'), s(2, 'abc')])]),
  s(4, 'Stuesensor'),
  s(6, 'action.devices.types.SENSOR'),
];

const graph = Buffer.concat([
  m(2, [
    s(1, 'home-1'),
    s(2, 'Hjemme'),
    m(7, protectDevice({ uuid: 'p-hall', name: 'Hallway', phx: '18B4300000000001', wired: true })),
    m(7, protectDevice({ uuid: 'p-kitchen', name: 'Matbod', phx: '18B4300000000002' })),
    m(7, sharedHomeyDevice),
    // The rooms only have references, not details.
    m(6, [s(1, 'room-1'), s(3, 'Gang'), m(5, [m(1, [s(1, 'p-hall')])])]),
  ]),
]);

const sensor = (name, state, silence = 'DISALLOWED') => m(5, [
  m(1, [s(1, 'name'), m(2, [s(3, name)])]),
  m(1, [s(1, 'currentSensorState'), m(2, [s(3, state)])]),
  m(1, [s(1, 'alarmState'), m(2, [s(3, 'IDLE')])]),
  m(1, [s(1, 'alarmSilenceState'), m(2, [s(3, silence)])]),
]);

// The list of sensors is a ScalarValue with an array of properties.
const sensorList = (smoke, co) => m(2, [s(1, 'currentSensorStateData'), m(2, [m(6, [
  m(1, [sensor('SmokeLevel', smoke)]),
  m(1, [sensor('CarbonMonoxideLevel', co)]),
])])]);

const traitsFor = (uuid, opts = {}) => m(1, [
  m(1, [s(1, uuid)]),
  m(2, [s(1, 'charging'),
    m(2, [s(1, 'descriptiveCapacityRemaining'), m(2, [s(3, opts.battery || 'full')])]),
    m(2, [s(1, 'capacityRemainingPercentage'), m(2, [double(2, 51)])])]),
  m(2, [s(1, 'deviceStatus'), m(2, [s(1, 'online'), m(2, [v(4, 1)])])]),
  m(2, [s(1, 'sensorState'),
    sensorList(opts.smoke || 'no smoke detected', opts.co || 'no carbon monoxide detected')]),
]);

// ---- protobuf ----

test('protobuf: long varints and unknown fields are read correctly', () => {
  const buffer = Buffer.concat([v(1, 300), s(2, 'hey'), double(9, 1.5), s(3, 'x')]);
  const fields = wire.decode(buffer);
  assert.equal(wire.first(fields, 1), 300);
  assert.equal(wire.text(fields, 2), 'hey');
  assert.equal(wire.double(fields, 9), 1.5);
  assert.equal(wire.text(fields, 3), 'x');
});

test('protobuf: a truncated response throws instead of giving half the data', () => {
  const buffer = s(2, 'hey hey');
  assert.throws(() => wire.decode(buffer.subarray(0, buffer.length - 2)), /Truncated/);
});

test('the requests ask for hidden Nest types and the right devices', () => {
  const request = wire.decode(homeGraphRequest('req-1'));
  assert.equal(wire.text(request, 3), 'req-1');
  assert.deepEqual([...wire.first(request, 10)], [1, 2]);

  const traits = wire.decode(traitsRequest(['a', 'b']));
  assert.deepEqual(wire.messages(traits, 1).map((ref) => wire.text(ref, 1)), ['a', 'b']);
});

// ---- the device list ----

test('device list: the Protects are found, the room comes from the room reference', () => {
  const devices = parseHomeGraph(graph);
  const protects = devices.filter(isProtect);
  assert.equal(protects.length, 2, 'the shared Homey device is not a Protect');

  const hall = protects.find((d) => d.uuid === 'p-hall');
  assert.equal(hall.name, 'Hallway', 'the nameless room reference must not wipe out the name');
  assert.equal(hall.room, 'Gang');
  assert.equal(deviceKey(hall), '18B4300000000001');
  assert.deepEqual(hall.attributes.supportedEnergySources, ['WIRE', 'BATTERY']);
});

// ---- state ----

test('the state: smoke, CO, battery and connectivity', () => {
  const traits = parseTraits(Buffer.concat([traitsFor('p-hall')]));
  const t = traits.get('p-hall');
  assert.equal(t.charging.capacityRemainingPercentage, 51);
  assert.equal(t.deviceStatus.online, true);
  assert.equal(t.sensorState.currentSensorStateData[0].currentSensorState, 'no smoke detected');
});

test('Foyer state gives the same capabilities as home.nest.com where it knows something', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const traits = parseTraits(traitsFor('p-hall')).get('p-hall');
  const serials = new Map([['18B4300000000001', '06CA01AC00000001']]);
  const state = foyerState(hall, traits, serials);

  assert.equal(state.id, '06CA01AC00000001', 'same id as the Homey device, via the stored link');
  assert.equal(state.wired, true);
  assert.equal(state.replaceBy, '2032-08-23T07:00:00.000Z');

  const caps = toCapabilities(state);
  assert.deepEqual(caps, { alarm_smoke: false, alarm_co: false, alarm_battery: false });
  assert.equal('alarm_heat' in caps, false, 'heat is unknown in Foyer and must be left untouched');
  assert.equal('alarm_tamper' in caps, false);
  assert.equal('measure_voltage' in caps, false);
});

test('smoke or "high" is a full alarm; low battery gives a battery alarm', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const smoke = foyerState(hall, parseTraits(traitsFor('p-hall', { smoke: 'smoke detected' })).get('p-hall'));
  assert.equal(smoke.smoke, STATUS_EMERGENCY);
  const co = foyerState(hall, parseTraits(traitsFor('p-hall', { co: 'high', battery: 'low' })).get('p-hall'));
  assert.equal(co.co, STATUS_EMERGENCY);
  assert.equal(toCapabilities(co).alarm_battery, true);
  const medium = foyerState(hall, parseTraits(traitsFor('p-hall', { co: 'medium' })).get('p-hall'));
  assert.equal(medium.co, 0, 'medium CO is below the alarm threshold');
});

test('unknown text from Google becomes unknown, not "no alarm"', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall', { smoke: 'something new' })).get('p-hall'));
  assert.equal(state.smoke, null);
  assert.equal('alarm_smoke' in toCapabilities(state), false);
});

test('without a stored link the device key is used as id', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  assert.equal(foyerState(hall, {}).id, '18B4300000000001');
});

test('"the alarm is over" works in Foyer even though heat is unknown', () => {
  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall')).get('p-hall'));
  assert.equal(alarms(state).any, false);
  assert.equal(alarms({ ...state, source: undefined }).any, null, 'home.nest.com state with unknown heat is still unknown');
});

// ---- the app ----

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {}, Device: class {}, Driver: class {} };
  return originalLoad.call(this, request, ...rest);
};
const NestProtectApp = require('../app');
const ProtectDevice = require('../drivers/protect/device');
Module._load = originalLoad;

// The default is the setup from before the shutdown: issueToken and cookie. Without
// issueToken the app is in pure Google Home mode, and that is tested separately.
const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y';

function makeApp(settings = {}) {
  const store = { issueToken: ISSUE_TOKEN, ...settings };
  const app = new NestProtectApp();
  app.homey = {
    setTimeout: () => 0,
    clearTimeout() {},
    settings: { get: (key) => store[key], set: (key, value) => { store[key] = value; } },
  };
  app.store = store;
  app.protect = new EventEmitter();
  app.log = () => {};
  app.error = () => {};
  app._states = new Map();
  app._foyerDevices = [];
  app._foyerDevicesAt = 0;
  app._anyAlarms = null;
  app._mode = 'nest';
  app._anyStarted = { trigger: async () => {} };
  app._anyStopped = { trigger: async () => {} };
  return app;
}

test('the app remembers the key → serial number link while home.nest.com answers', () => {
  const app = makeApp();
  app._buckets = [{
    object_key: 'topaz.18B4300000000001',
    value: { serial_number: '06CA01AC00000001', smoke_status: 0 },
  }];
  app._whereMap = new Map();
  app.publish();
  assert.deepEqual(app.store.deviceKeys, { '18B4300000000001': '06CA01AC00000001' });
});

test('a Google Home round publishes the detectors under the same id as before', async () => {
  const app = makeApp({ deviceKeys: { '18B4300000000001': '06CA01AC00000001' } });
  const fake = {
    devices: async () => parseHomeGraph(graph),
    traits: async () => parseTraits(Buffer.concat([traitsFor('p-hall'), traitsFor('p-kitchen')])),
  };
  const client = {};
  app._foyer = fake;
  app._foyer.nestClient = client;

  const published = [];
  app.protect.on('states', (states) => published.push([...states.keys()]));
  await app._pollFoyer(client);

  assert.deepEqual(published, [['06CA01AC00000001', '18B4300000000002']]);
  assert.equal(app.isHome(), null, 'Home/Away is unknown in Google Home');
});

test('forced Google Home mode via the setting', () => {
  assert.equal(makeApp({ connectionMode: 'googlehome' })._usingFoyer(), true);
  assert.equal(makeApp()._usingFoyer(), false);
});

// ---- the device ----

test('a Protect in Google Home mode removes no capabilities and does not wipe info', async () => {
  const device = new ProtectDevice();
  const settings = { serial: '06CA01AC00000001', model: 'Topaz-2.7', checkSensors: '✓ ok', software: '4.0' };
  let removed = 0;
  device.homey = {
    app: { isHome: () => null },
    __: (key) => key,
    i18n: { getLanguage: () => 'en' },
    clock: { getTimezone: () => 'Europe/Oslo' },
    flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
  };
  device._id = '06CA01AC00000001';
  device._warnings = null;
  device.log = () => {};
  device.error = () => {};
  device.setAvailable = async () => {};
  device.setUnavailable = async () => {};
  device.hasCapability = () => true;
  device.getCapabilities = () => ['alarm_smoke', 'presence', 'measure_voltage'];
  device.removeCapability = async () => { removed += 1; };
  device.addCapability = async () => {};
  device.setCapabilityValue = async () => {};
  device.getCapabilityValue = () => null;
  device.getEnergy = () => ({ batteries: ['AA', 'AA', 'AA'] });
  device.setEnergy = async () => {};
  device.getSetting = (key) => settings[key];
  device.setSettings = async (next) => Object.assign(settings, next);

  const [hall] = parseHomeGraph(graph).filter(isProtect);
  const state = foyerState(hall, parseTraits(traitsFor('p-hall')).get('p-hall'),
    new Map([['18B4300000000001', '06CA01AC00000001']]));
  await device._apply(new Map([[state.id, { state, label: 'Hallway' }]]));

  assert.equal(removed, 0);
  assert.equal(settings.model, 'Topaz-2.7', 'the model from home.nest.com is kept');
  assert.equal(settings.checkSensors, '✓ ok', 'the checks from home.nest.com are kept');
  assert.equal(settings.software, '5.0rc38', 'what Google Home actually knows is updated');
});

// ---- the switchover ----

test('when home.nest.com stops answering, the app switches to Google Home', async () => {
  const app = makeApp({ deviceKeys: { '18B4300000000001': '06CA01AC00000001' } });
  app._connectionTrigger = { trigger: async () => {} };
  app._buckets = [];
  app._launchedAt = 0;
  app._reauths = 0;
  app._lastUpdate = null;
  app._sleep = async () => {};

  let launches = 0;
  const client = {
    // This is how it looks when home.nest.com is gone: Google gives a token, Nest does not answer.
    appLaunch: async () => { launches += 1; throw new Error('Fetching devices from Nest failed (HTTP 404)'); },
    invalidate() {},
  };
  app._client = client;
  app._foyer = {
    nestClient: client,
    devices: async () => parseHomeGraph(graph),
    traits: async () => {
      app._stopped = true;
      return parseTraits(Buffer.concat([traitsFor('p-hall'), traitsFor('p-kitchen')]));
    },
  };

  await app._run();

  assert.equal(launches, 3, 'three attempts against home.nest.com before the switch');
  assert.equal(app._mode, 'foyer');
  assert.equal(app.isConnected(), true);
  assert.ok(app.states().has('06CA01AC00000001'));
});

// ---- JSPB: the cookie route ----
//
// The same home and the same state as the binary fixtures above, written the way
// clients6.google.com sends them: field n at position n-1. The shape is taken from a
// real response 13.12.2026, without real names or ids.

const at = (entries) => {
  const list = [];
  for (const [field, value] of Object.entries(entries)) list[Number(field) - 1] = value;
  return Array.from(list, (item) => (item === undefined ? null : item));
};
const jText = (value) => at({ 3: value });
const jStruct = (entries) => [entries.map(([name, value]) => [name,
  Array.isArray(value) ? at({ 6: [value.map(jText)] }) : jText(value)])];

const jProtect = ({
  uuid, name, phx, wired = false, expiry = '1976857200',
}) => at({
  1: [uuid, ['nest-home-assistant-prod', `z.2.2.${uuid}`]],
  4: name,
  6: 'action.devices.types.SMOKE_DETECTOR',
  7: ['action.devices.traits.SensorState'],
  17: ['NEST', 'Nest Protect', null, '5.0rc38'],
  20: jStruct([['expiryDate', expiry], ['supportedEnergySources', wired ? ['WIRE', 'BATTERY'] : ['BATTERY']]]),
  39: [[['PHX', `DEVICE_${phx}`]]],
});

const jGraph = at({
  2: [at({
    1: 'home-1',
    2: 'Hjemme',
    6: [at({ 1: 'room-1', 3: 'Gang', 5: [[['p-hall']]] })],
    7: [
      jProtect({ uuid: 'p-hall', name: 'Hallway', phx: '18B4300000000001', wired: true }),
      jProtect({ uuid: 'p-kitchen', name: 'Matbod', phx: '18B4300000000002' }),
      at({ 1: ['homey-1', ['athom-cloud-assistant-devices', 'abc']], 4: 'Stuesensor', 6: 'action.devices.types.SENSOR' }),
    ],
  })],
});

const jSensor = (name, state, silence = 'DISALLOWED') => at({
  5: [[
    ['name', jText(name)],
    ['currentSensorState', jText(state)],
    ['alarmState', jText('IDLE')],
    ['alarmSilenceState', jText(silence)],
  ]],
});

const jTraitsFor = (uuid, opts = {}) => [[uuid], [
  ['charging', [
    ['descriptiveCapacityRemaining', jText(opts.battery || 'full')],
    ['capacityRemainingPercentage', at({ 2: 51 })],
  ]],
  ['deviceStatus', [['online', at({ 4: 1 })]]],
  ['sensorState', [['currentSensorStateData', at({ 6: [[
    jSensor('SmokeLevel', opts.smoke || 'no smoke detected'),
    jSensor('CarbonMonoxideLevel', opts.co || 'no carbon monoxide detected'),
  ]] })]]],
]];

test('JSPB: the device list reads the same as the binary response', () => {
  assert.deepEqual(parseHomeGraph(wire.fromJspb(jGraph)), parseHomeGraph(graph));
});

test('JSPB: the state reads the same as the binary response', () => {
  const json = parseTraits(wire.fromJspb([[jTraitsFor('p-hall', { smoke: 'smoke detected' })]]));
  const binary = parseTraits(traitsFor('p-hall', { smoke: 'smoke detected' }));
  assert.deepEqual(json, binary);
  assert.equal(json.get('p-hall').deviceStatus.online, true);
});

test('JSPB: high field numbers in a trailing object do not shift anything', () => {
  const fields = wire.fromJspb(['a', null, { 100: 'b' }]);
  assert.equal(wire.text(fields, 1), 'a');
  assert.equal(wire.text(fields, 100), 'b');
  assert.equal(fields.has(3), false);
});

test('JSPB: the requests have the shape clients6 accepts', () => {
  // Field 10 is the types; field 3 (request id) gives 503 and must not be included.
  assert.deepEqual(JSON.parse(homeGraphJspb()), [null, null, null, null, null, null, null, null, null, [1, 2]]);
  // Without the outermost layer Google answers 400.
  assert.deepEqual(JSON.parse(traitsJspb(['a', 'b'])), [[['a'], ['b']]]);
});

// A fake fetch that answers what clients6 would answer, and remembers what was sent.
function fakeFetch(respond) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    const { status = 200, body = '', setCookies = [] } = respond(url, options);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { getSetCookie: () => setCookies },
    };
  };
  return { calls, restore: () => { global.fetch = original; } };
}

const WEB_COOKIE = 'SID=s; HSID=h; SSID=ss; APISID=a; SAPISID=sap; __Secure-1PSID=p1; __Secure-3PSID=p3; '
  + '__Secure-1PAPISID=sap1; __Secure-3PAPISID=sap3; LSID=accounts-only; __Host-GAPS=accounts-only';
const API_KEY = `AIza${'x'.repeat(35)}`;

test("cookie route: signs the call, sends only the browser's cookies and keeps the rotation", async () => {
  const saved = [];
  const fake = fakeFetch((url) => (url.endsWith('GetHomeGraph')
    ? { body: JSON.stringify(jGraph), setCookies: ['SIDCC=new; Path=/; Domain=.google.com'] }
    : { body: JSON.stringify([[jTraitsFor('p-hall'), jTraitsFor('p-kitchen')]]) }));
  try {
    const foyer = new FoyerClient({
      web: { apiKey: API_KEY, getCookie: () => WEB_COOKIE, onSetCookies: async (list) => saved.push(...list) },
    });
    const protects = (await foyer.devices()).filter(isProtect);
    assert.equal(protects.length, 2);
    const traits = await foyer.traits(protects.map((d) => d.uuid));
    assert.equal(traits.size, 2);

    const [{ url, options }] = fake.calls;
    assert.equal(url, 'https://googlehomefoyer-pa.clients6.google.com/$rpc/google.internal.home.foyer.v1.StructuresService/GetHomeGraph');
    assert.equal(options.headers['content-type'], 'application/json+protobuf');
    assert.equal(options.headers['x-goog-api-key'], API_KEY);
    assert.equal(options.headers.origin, 'https://home.google.com');
    assert.match(options.headers.authorization, /^SAPISIDHASH \d+_[0-9a-f]{40} SAPISID1PHASH \d+_[0-9a-f]{40} SAPISID3PHASH \d+_[0-9a-f]{40}$/);
    assert.ok(!options.headers.cookie.includes('LSID'), 'cookies for accounts.google.com are not sent');
    assert.ok(!options.headers.cookie.includes('__Host-'), 'host cookies are not sent');
    assert.deepEqual(saved, ['SIDCC=new; Path=/; Domain=.google.com']);
    assert.equal(foyer.via, 'cookie');
  } finally {
    fake.restore();
  }
});

test('cookie route: 403 without an API key is a key error, 401 is a sign-out', async () => {
  const unregistered = JSON.stringify([7, "Method doesn't allow unregistered callers (callers without established identity). Please use API Key"]);
  let fake = fakeFetch(() => ({ status: 403, body: unregistered }));
  try {
    await assert.rejects(webCall('StructuresService', 'GetHomeGraph', '[]', { cookie: WEB_COOKIE, apiKey: API_KEY }),
      (error) => error instanceof FoyerError && error.apiKey === true && error.auth === false);
  } finally {
    fake.restore();
  }
  fake = fakeFetch(() => ({ status: 401, body: JSON.stringify([16, 'Request had invalid authentication credentials.']) }));
  try {
    await assert.rejects(webCall('StructuresService', 'GetHomeGraph', '[]', { cookie: WEB_COOKIE, apiKey: API_KEY }),
      (error) => error instanceof FoyerError && error.auth === true);
  } finally {
    fake.restore();
  }
});

test('rejected issueToken: the client moves to the cookie route and stays there', async () => {
  const refused = Object.assign(new Error('Google says this session is signed out (USER_LOGGED_OUT).'), {
    name: 'NestAuthError', retryable: false,
  });
  let tokenCalls = 0;
  const switched = [];
  const fake = fakeFetch(() => ({ body: JSON.stringify(jGraph) }));
  try {
    const foyer = new FoyerClient({
      getAccessToken: async () => { tokenCalls += 1; throw refused; },
      web: { apiKey: API_KEY, getCookie: () => WEB_COOKIE },
      log: (line) => switched.push(line),
    });
    assert.equal(foyer.via, 'token');
    assert.equal((await foyer.devices()).filter(isProtect).length, 2);
    assert.equal(foyer.via, 'cookie');
    await foyer.devices();
    assert.equal(tokenCalls, 1, 'the token route is not tried again');
    assert.equal(switched.length, 1);
  } finally {
    fake.restore();
  }
});

test('a network outage against issueToken does not change route', async () => {
  const offline = Object.assign(new Error('Could not reach Google (ENOTFOUND)'), { name: 'NestAuthError', retryable: true });
  const fake = fakeFetch(() => ({ body: JSON.stringify(jGraph) }));
  try {
    const foyer = new FoyerClient({
      getAccessToken: async () => { throw offline; },
      web: { apiKey: API_KEY, getCookie: () => WEB_COOKIE },
    });
    await assert.rejects(foyer.devices(), /ENOTFOUND/);
    assert.equal(foyer.via, 'token');
    assert.equal(fake.calls.length, 0);
  } finally {
    fake.restore();
  }
});

test('without issueToken the app is in pure Google Home mode and never tries home.nest.com', () => {
  const app = makeApp({ issueToken: '', cookie: WEB_COOKIE, googleApiKey: API_KEY });
  assert.equal(app._usingFoyer(), true);
  assert.equal(app._nestPossible(), false);
  assert.equal(app._webRoute(), true);
  // The key is built in, so the cookie route exists without the user doing anything.
  assert.equal(makeApp({ cookie: WEB_COOKIE })._webRoute(), true, 'built-in key');
  assert.equal(makeApp({ cookie: '__Secure-3PSID=p3' })._webRoute(), false, 'the cookie cannot sign');
});

test('rejected issueToken in home.nest.com mode: the app goes straight to Google Home via the cookie', async () => {
  const { NestAuthError } = require('../lib/nest-auth');
  const app = makeApp({ cookie: WEB_COOKIE, googleApiKey: API_KEY, deviceKeys: { '18B4300000000001': '06CA01AC00000001' } });
  app._connectionTrigger = { trigger: async () => {} };
  app._buckets = [];
  app._launchedAt = 0;
  app._reauths = 0;
  app._lastUpdate = null;
  const slept = [];
  app._sleep = async (ms) => { slept.push(ms); };

  const client = {
    appLaunch: async () => { throw new NestAuthError('Google says this session is signed out (USER_LOGGED_OUT).', { retryable: false }); },
    invalidate() {},
  };
  app._client = client;
  app._foyer = {
    nestClient: client,
    via: 'cookie',
    devices: async () => parseHomeGraph(graph),
    traits: async () => {
      app._stopped = true;
      return parseTraits(Buffer.concat([traitsFor('p-hall'), traitsFor('p-kitchen')]));
    },
  };

  await app._run();

  assert.equal(app._mode, 'foyer');
  assert.ok(!slept.includes(30 * 60 * 1000), 'no half hour wait when the cookie route works');
  assert.ok(app.states().has('06CA01AC00000001'));
});

test("Google's error text is never cut in the middle of an address", () => {
  const google = JSON.stringify([16, 'Request had invalid authentication credentials. Expected OAuth 2 access token, '
    + 'login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.']);
  const message = webErrorMessage(google);
  assert.ok(!message.includes('developers.goo'), message);
  assert.ok(!message.includes('http'), message);
  assert.match(message, /^Request had invalid authentication credentials\./);
  assert.ok(message.length <= 161);
  assert.equal(webErrorMessage('<html>not json</html>'), null);
});

test('testing values: when both routes are rejected, the message that says what to do is shown', async () => {
  const { NestClient } = require('../lib/nest-client');
  const { NestAuthError } = require('../lib/nest-auth');
  const app = makeApp();
  app.homey.__ = (key) => key;
  const original = NestClient.prototype.appLaunch;
  NestClient.prototype.appLaunch = async () => {
    throw new NestAuthError('Google says this session is signed out (USER_LOGGED_OUT).', { retryable: false, code: 'USER_LOGGED_OUT' });
  };
  const fake = fakeFetch(() => ({ status: 401, body: JSON.stringify([16, 'Request had invalid authentication credentials.']) }));
  try {
    await assert.rejects(app.testCredentials({ issueToken: ISSUE_TOKEN, cookie: WEB_COOKIE }), /USER_LOGGED_OUT/);
  } finally {
    fake.restore();
    NestClient.prototype.appLaunch = original;
  }
});

