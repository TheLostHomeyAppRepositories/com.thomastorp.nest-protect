'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const Module = require('module');

// homey only exists on a Homey. The app class only needs a base class to
// inherit from for what is tested here.
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {} };
  return originalLoad.call(this, request, ...rest);
};
const NestProtectApp = require('../app');
Module._load = originalLoad;

const { NestAuthError } = require('../lib/nest-auth');

const MINUTE = 60 * 1000;

// An app with a fake clock. The timers only fire when the test advances the clock, so
// five minutes of waiting takes no time.
function makeApp() {
  let now = 0;
  const timers = new Map();
  let nextId = 1;
  const homey = {
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now && timers.has(id)) { timers.delete(id); timer.fn(); }
    }
  };

  const app = new NestProtectApp();
  app.homey = homey;
  app.protect = new EventEmitter();
  app.log = () => {};
  app.error = () => {};
  app._connectionTrigger = { trigger: async () => {} };
  app.announced = [];
  app.protect.on('connection', (online) => app.announced.push(online));
  return { app, advance };
}

const networkError = () => new Error('fetch failed');
const signedOut = () => new NestAuthError('USER_LOGGED_OUT', { retryable: false, code: 'USER_LOGGED_OUT' });

test('a four minute network outage does not mark the devices', () => {
  const { app, advance } = makeApp();
  app.setConnected(true);
  app.setConnected(false, networkError());
  advance(4 * MINUTE);
  app.setConnected(true);
  advance(10 * MINUTE);

  assert.deepEqual(app.announced, [true]);
  assert.equal(app.devicesOnline(), true);
});

test('an outage lasting more than five minutes marks the devices', () => {
  const { app, advance } = makeApp();
  app.setConnected(true);
  app.setConnected(false, networkError());
  advance(6 * MINUTE);

  assert.deepEqual(app.announced, [true, false]);
  assert.equal(app.devicesOnline(), false);
});

test('the status is disconnected at once, even though the devices wait', () => {
  const { app } = makeApp();
  app.setConnected(true);
  app.setConnected(false, networkError());

  assert.equal(app.isConnected(), false);
  assert.equal(app.devicesOnline(), true);
});

test('a sign-in error marks the devices at once', () => {
  const { app } = makeApp();
  app.setConnected(true);
  app.setConnected(false, signedOut());

  assert.deepEqual(app.announced, [true, false]);
});

test('missing values mark the devices at once', () => {
  const { app } = makeApp();
  const missing = new Error('The cookie is missing');
  missing.needsUser = true;
  app.setConnected(false, missing);

  assert.deepEqual(app.announced, [false]);
});

test('a network outage that turns into a sign-out is shown at once', () => {
  const { app } = makeApp();
  app.setConnected(true);
  app.setConnected(false, networkError());
  app.setConnected(false, signedOut());

  assert.deepEqual(app.announced, [true, false]);
});

test('two quick saves give one restart', () => {
  const { app, advance } = makeApp();
  let restarts = 0;
  app.restart = () => { restarts += 1; };

  app.scheduleRestart();
  advance(200);
  app.scheduleRestart();
  advance(1000);
  assert.equal(restarts, 0, 'waiting for the second value to land');
  advance(1000);
  assert.equal(restarts, 1);
});

test('a wake while the loop is busy is not lost', async () => {
  const { app } = makeApp();
  app.wake();

  // Would otherwise have slept for half an hour.
  const result = await Promise.race([
    app._sleep(30 * MINUTE).then(() => 'woke'),
    new Promise((resolve) => setImmediate(() => resolve('still asleep'))),
  ]);
  assert.equal(result, 'woke');
});

test('a remembered wake only applies to one sleep', async () => {
  const { app } = makeApp();
  app.wake();
  await app._sleep(30 * MINUTE);

  const result = await Promise.race([
    app._sleep(30 * MINUTE).then(() => 'woke'),
    new Promise((resolve) => setImmediate(() => resolve('still asleep'))),
  ]);
  assert.equal(result, 'still asleep');
});
