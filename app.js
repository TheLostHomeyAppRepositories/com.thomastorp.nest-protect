'use strict';

const Homey = require('homey');
const EventEmitter = require('events');

const { NestClient, subscribeObjects, mergeBuckets } = require('./lib/nest-client');
const { NestAuthError } = require('./lib/nest-auth');
const { parseTopaz, alarms, combinedAlarms } = require('./lib/topaz');
const { buildWhereMap, deviceLabel, whereIdOf } = require('./lib/where');
const { FoyerClient, FoyerError } = require('./lib/foyer');
const { isProtect, deviceKey, foyerState } = require('./lib/foyer-protect');
const { isSensorBucket, parseKryptonite, ageMinutes } = require('./lib/kryptonite');
const { hasWebCookies, DEFAULT_API_KEY } = require('./lib/google-web');
const {
  SETTING_ISSUE_TOKEN, SETTING_COOKIE, SETTING_API_KEY, readSettings, validate, backoffMs,
} = require('./lib/protect-config');

// Names and room layout change rarely, but they do change. A full refetch once an
// hour costs little and picks up alarms that have been added or moved.
const RELAUNCH_INTERVAL_MS = 60 * 60 * 1000;

// How long the connection has to be down before it is worth waking someone. A
// critical notification should mean "do something now", and a five-second network
// hiccup does not: if they come too often you stop reacting to them, and then they
// do not work the day it matters. The app renews the sign-in roughly every 50
// minutes, so an outage that survives an hour has survived the app's own attempt
// at repairing itself.
const OFFLINE_ALERT_MS = 60 * 60 * 1000;

// How long we wait before retrying after Google has rejected the sign-in. Long,
// because a revoked cookie does not fix itself and there is no point in nagging.
// But not never: a 401 can also come from Google tightening up for a moment, and
// an app that gives up for good because of that is useless as a smoke alarm.
const REAUTH_RETRY_MS = 30 * 60 * 1000;

// The settings page and the repair flow save the issue token and the cookie as two
// separate settings. If the app started signing in on the first one, it used the
// new address with the old cookie, got USER_LOGGED_OUT and settled down to wait
// half an hour. Seen in a diagnostics report: a correct repair that looked signed
// out until the user pressed refresh. Short enough that nobody notices, long
// enough for both values to land.
const SETTINGS_SETTLE_MS = 1500;

// How long a network outage may last before the devices are marked unavailable.
// An outage towards Nest usually lasts a few minutes and resolves itself, and a
// user who saw all the alarms blink unavailable reported it as the app
// "disconnecting after 15 minutes". Sign-in errors do not wait: they require the
// user to act, and then it should show right away.
const UNAVAILABLE_GRACE_MS = 5 * 60 * 1000;

// How many failures in a row before we suspect it is not the network but the
// address we are calling. Nest moves the transport host between czfeNN machines
// without notice, and a subscribe against a host that has been taken out of
// service fails just as faithfully every time. Without this the app keeps trying
// the same dead address until the scheduled app_launch comes along and gives us a
// new one, up to an hour later.
const RELAUNCH_AFTER_FAILURES = 3;

// Shortest time between two subscribe rounds. Normally the request hangs open for
// minutes, but it can also return immediately: on timeout, abort, expired session
// or an empty response. Without a floor here the loop would in that situation spin
// as fast as the machine can manage and hammer Nest.
const MIN_SUBSCRIBE_GAP_MS = 2000;

// How long we wait when the account answers correctly but has no Protect. Without
// this the loop would call app_launch over and over without a pause, because
// "no buckets" looks like "not fetched yet".
const EMPTY_ACCOUNT_RETRY_MS = 5 * 60 * 1000;

// How long we let a subscribe stay open before we abort it ourselves. Nest usually
// closes first, but without a deadline of our own, a connection that neither
// answers nor closes can hang until undici gives up, and then as an unexpected
// error instead of a normal round.
const SUBSCRIBE_DEADLINE_MS = 4 * 60 * 1000;

// How many times in a row Nest may ask for a new sign-in before we treat it as an
// error and back off. Once is normal when a JWT expires in the middle of an open
// connection; several in a row means something is not sticking.
const MAX_CONSECUTIVE_REAUTHS = 3;

// ---- Google Home (Foyer) ----
//
// Google shuts down home.nest.com on 25.01.2027. The app still fetches everything
// from there as long as it answers, because its long-poll delivers alarms within a
// second and more data. If it stops answering, the app switches to Google Home's
// own backend with the same Google token, and tries home.nest.com again once an
// hour.
//
// If the user has entered the API key from home.google.com, Google Home has one
// more way in: the same cookie, signed the way the website does it. It is used
// when the issueToken is rejected, and is the only way for anyone setting up
// without an issueToken (which everyone must after the shutdown).

// How often the alarm state is fetched from Google Home. Foyer has no long-poll,
// so this is the delay of a notification in Homey. The alarms themselves still
// sound immediately and alert each other.
const FOYER_POLL_MS = 15 * 1000;

// The device list changes rarely and costs more to fetch than the state.
const FOYER_DEVICES_INTERVAL_MS = 60 * 60 * 1000;

// How many failures against home.nest.com in a row before we try Google Home. Low
// enough that the switch happens within a couple of minutes, high enough that a
// brief network hiccup does not move the app over.
const FOYER_AFTER_FAILURES = 3;

// How often we try home.nest.com again from Google Home mode.
const NEST_RETRY_MS = 60 * 60 * 1000;

// The setting that forces Google Home mode, for testing before the shutdown.
// 'auto' (default) or 'googlehome'. No button in the settings yet.
const SETTING_CONNECTION_MODE = 'connectionMode';

// The mapping from device key (18B430...) to the serial number the Homey devices
// have as their id. Saved while home.nest.com answers, since Foyer does not give
// the serial number, and without it the alarms would become new devices in Homey
// and take the flows and history with them.
const SETTING_DEVICE_KEYS = 'deviceKeys';

class NestProtectApp extends Homey.App {
  async onInit() {
    // One connection for the whole app. Seven devices each holding their own
    // subscribe open would be seven times the load for the same answer.
    this.protect = new EventEmitter();
    this.protect.setMaxListeners(0);

    this._client = null;
    this._buckets = [];
    // The structure bucket (Home/Away) and the derived away state. null = not yet
    // known, so the tile is not written on a guess.
    this._structure = null;
    this._away = null;
    this._whereMap = new Map();
    this._states = new Map();
    // The temperature sensors are kept completely separate from the alarms. The alarm
    // logic must never see them, and a sensor without a smoke field must not be read
    // as an alarm with unknown alarm state.
    this._sensorBuckets = [];
    this._sensorStates = new Map();
    // Unknown, not disconnected. If we started with `false`, the very first failed
    // connection would not count as a transition: setConnected returns early on an
    // unchanged value. The devices were then never marked unavailable, the timer for
    // the disconnect notification was never started, and the alarms kept their last
    // saved values as if everything was fine. That exact situation occurs when the
    // cookie has expired and Homey restarts.
    this._connected = null;
    this._lastError = null;
    this._lastUpdate = null;
    this._offlineTimer = null;
    this._offlineSince = null;
    this._offlineReported = false;
    this._stopped = false;
    this._launchedAt = 0;
    this._reauths = 0;
    // Combined alarm state for the whole house. Unknown until the first fetch, for the
    // same reason as _connected: without that the very first reading would look like a
    // transition, and "stopped alarming" would have fired on every startup. In the
    // middle of an ongoing alarm it would have stopped the flow handling it.
    this._anyAlarms = null;

    // How often and when Google last rotated the cookie. Lives here and not in the
    // client, because the client is reset after a rejected sign-in, and that is
    // exactly when the numbers are needed.
    this._cookieRotations = 0;
    this._cookieRotatedAt = null;

    // Which way the data arrives: 'nest' (home.nest.com) or 'foyer' (Google Home).
    // Always starts on home.nest.com, see FOYER_AFTER_FAILURES.
    this._mode = 'nest';
    this._foyer = null;
    this._foyerDevices = [];
    this._foyerDevicesAt = 0;
    this._nestRetryAt = 0;

    this.registerFlowCards();

    // New values require a new sign-in. We tear down and rebuild instead of trying to
    // repair a session that belongs to another account.
    this.homey.settings.on('set', (key) => {
      if (key === SETTING_CONNECTION_MODE || key === SETTING_API_KEY) {
        this.scheduleRestart();
        return;
      }
      if (key !== SETTING_ISSUE_TOKEN && key !== SETTING_COOKIE) return;
      // Our own rotated cookie is not a change the user made, and must not tear down a
      // working session.
      if (key === SETTING_COOKIE
        && this.homey.settings.get(SETTING_COOKIE) === this._writtenCookie) return;
      this.scheduleRestart();
    });

    this.start();
    this.log(`Nest Protect v${this.manifest.version} started`);
  }

  async onUninit() {
    this._stopped = true;
    if (this._abort) this._abort.abort();
    if (this._offlineTimer) this.homey.clearTimeout(this._offlineTimer);
    if (this._sleepTimer) this.homey.clearTimeout(this._sleepTimer);
    if (this._restartTimer) this.homey.clearTimeout(this._restartTimer);
    if (this._unavailableTimer) this.homey.clearTimeout(this._unavailableTimer);
    this.wake();
  }

  // Waits until both values are saved before the app signs in again; see
  // SETTINGS_SETTLE_MS. Each new save pushes the start a little further out.
  scheduleRestart() {
    if (this._restartTimer) this.homey.clearTimeout(this._restartTimer);
    this._restartTimer = this.homey.setTimeout(() => {
      this._restartTimer = null;
      this.restart();
    }, SETTINGS_SETTLE_MS);
  }

  // ---- connection ----

  client() {
    if (this._client) return this._client;

    const { issueToken, cookie, apiKey } = readSettings(this.homey.settings);
    const problems = validate({ issueToken, cookie, apiKey });
    if (problems.length > 0) {
      const error = new Error(this.homey.__(`error.${problems[0]}`));
      // Missing values do not resolve themselves; the devices should show it right away
      // instead of waiting out the network grace period.
      error.needsUser = true;
      throw error;
    }

    this._client = new NestClient({
      issueToken,
      cookie,
      log: (...args) => this.log('[nest]', ...args),
      // Google rotates the cookie at every sign-in. Unless it is written back, the
      // sign-in does not survive a restart of the app.
      onCredentials: async ({ cookie: rotated, rotated: names = [] }) => {
        // The value is remembered so the listener can recognise our own write. A flag
        // around the await did not hold: the event arrives when it arrives, and if the
        // flag had already turned false again, the app would have restarted every time
        // Google rotated the cookie, that is, at every sign-in.
        this._writtenCookie = rotated;
        await this.homey.settings.set(SETTING_COOKIE, rotated);
        this._cookieRotations += 1;
        this._cookieRotatedAt = new Date().toISOString();
        // Names only. The values are the Google session and do not belong in a log.
        this.log(`Cookie rotated by Google and saved (${names.join(', ') || 'unknown'})`);
      },
    });

    return this._client;
  }

  // Forced refetch. Without this you have to wait for Nest to send something of its
  // own accord, and that can take hours when everything is fine, which is exactly
  // when you want to make sure the chain works.
  async refreshNow() {
    this._launchedAt = 0;
    // Aborts a subscribe that could otherwise have stayed open for minutes more, and
    // wakes the loop if it is sleeping in a retry interval.
    if (this._abort) this._abort.abort();
    this.wake();
    this.log('Forced refresh requested');
  }

  restart() {
    this.log('Settings changed, reconnecting');
    this._client = null;
    this._buckets = [];
    this._structure = null;
    this._away = null;
    this._sensorBuckets = [];
    this._sensorStates = new Map();
    this._launchedAt = 0;
    this._reauths = 0;
    this._mode = 'nest';
    this._foyer = null;
    this._foyerDevices = [];
    this._foyerDevicesAt = 0;
    this._nestRetryAt = 0;

    // New settings can point to another Nest account. Then neither the devices nor the
    // room names belong here any longer, and they must go before the new fetch
    // arrives. Otherwise an alarm from the previous account would have stayed
    // available with its old values.
    this._states = new Map();
    this._whereMap = new Map();
    this._lastUpdate = null;
    // New account, new baseline. Carrying the previous account's alarm state over here
    // would have created a transition that never happened.
    this._anyAlarms = null;
    this.protect.emit('states', this._states);
    if (this._abort) this._abort.abort();
    // New values should take effect right away, not after a half-hour retry interval
    // has run out.
    this.wake();
  }

  start() {
    if (this._loop) return;
    this._loop = this._run().catch((error) => this.error('Main loop stopped unexpectedly', error));
  }

  // The main loop. Fetches everything once, and then hangs on a subscribe that
  // answers the moment something changes. Everything else in the app listens to
  // this.
  async _run() {
    let attempt = 0;

    while (!this._stopped) {
      try {
        const client = this.client();

        if (this._usingFoyer()) {
          // Once an hour we check whether home.nest.com is back. It delivers alarms within a
          // second, so it is preferable when it answers.
          if (this._nestPossible() && Date.now() >= this._nestRetryAt) {
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            try {
              await this._launch(client);
              this._mode = 'nest';
              this.log('home.nest.com answers again, switching back from Google Home');
              attempt = 0;
              this.setConnected(true);
              continue;
            } catch (error) {
              this.log(`home.nest.com still unavailable (${error.message}), staying on Google Home`);
            }
          }
          await this._pollFoyer(client);
          attempt = 0;
          this.setConnected(true);
          await this._sleep(FOYER_POLL_MS);
          continue;
        }

        const stale = Date.now() - this._launchedAt > RELAUNCH_INTERVAL_MS;
        if (this._buckets.length === 0 || stale) {
          await this._launch(client);
          // An account without Protect is not an error, but it must not become a tight
          // loop: with no buckets we hit this branch again immediately.
          if (this._buckets.length === 0) {
            this.setConnected(true);
            await this._sleep(EMPTY_ACCOUNT_RETRY_MS);
            continue;
          }
        } else {
          const started = Date.now();
          await this._listen(client);
          const elapsed = Date.now() - started;
          if (elapsed < MIN_SUBSCRIBE_GAP_MS) await this._sleep(MIN_SUBSCRIBE_GAP_MS - elapsed);
        }

        attempt = 0;
        this.setConnected(true);
      } catch (error) {
        attempt += 1;
        this.setConnected(false, error);

        // If Google rejects the issueToken for good, but the cookie route to Google Home
        // is set up, we try it before settling down to wait. That is how the app survives
        // the issueToken address dying along with home.nest.com.
        if (this._mode === 'nest' && this._client && this._webRoute()
          && error instanceof NestAuthError && error.retryable === false) {
          try {
            await this._pollFoyer(this._client);
            this._mode = 'foyer';
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            this.log(`The issue token was refused (${error.message}); switched to Google Home via the cookie`);
            attempt = 0;
            this.setConnected(true);
            await this._sleep(FOYER_POLL_MS);
            continue;
          } catch (foyerError) {
            this.error(`Google Home is not reachable either (${foyerError.message})`);
          }
        }

        // A revoked or expired cookie rarely resolves by retrying right away, so we wait
        // a long time. But we never give up entirely: an app that stops for good because
        // Google answered 401 once is an app that silently stops warning about fire. The
        // client is reset so the settings are read again: maybe they have been fixed in
        // the meantime.
        if (error instanceof NestAuthError && error.retryable === false) {
          this.error(
            `Google rejected the sign-in (${error.message}). `
            + `Retrying in ${REAUTH_RETRY_MS / 60000} min.`,
          );
          this._client = null;
          attempt = 0;
          await this._sleep(REAUTH_RETRY_MS);
          continue;
        }

        // If home.nest.com does not answer after a few attempts, but Google still gives us
        // a token, we try Google Home. That is how the app survives the shutdown on
        // 25.01.2027 without anyone having to do anything.
        if (this._mode === 'nest' && attempt >= FOYER_AFTER_FAILURES && this._client) {
          try {
            await this._pollFoyer(this._client);
            this._mode = 'foyer';
            this._nestRetryAt = Date.now() + NEST_RETRY_MS;
            this.log(`home.nest.com failed ${attempt} times in a row (${error.message}); switched to Google Home`);
            attempt = 0;
            this.setConnected(true);
            await this._sleep(FOYER_POLL_MS);
            continue;
          } catch (foyerError) {
            this.error(`Google Home is not reachable either (${foyerError.message})`);
          }
        }

        // If Google Home fails with a rejected sign-in, the token is fetched again next
        // round instead of reusing the same rejected one.
        if (error instanceof FoyerError && error.auth && this._client) this._client.invalidate();

        // After a few failures in a row we stop trusting the transport host and fetch
        // everything again. app_launch gives a fresh address, and that is the only way out
        // when the old one has been taken out of service.
        if (attempt >= RELAUNCH_AFTER_FAILURES && this._launchedAt !== 0) {
          this.error(`${attempt} failures in a row, fetching a new transport host on the next attempt`);
          this._launchedAt = 0;
          // The client does not exist if the failure came from missing settings.
          if (this._client) this._client.invalidate();
        }

        const wait = backoffMs(attempt);
        this.error(`Attempt ${attempt} failed (${error.message}), retrying in ${wait / 1000}s`);
        await this._sleep(wait);
      }
    }
  }

  // ---- Google Home (Foyer) ----

  _foyerForced() {
    return this.homey.settings.get(SETTING_CONNECTION_MODE) === 'googlehome';
  }

  // Without an issueToken there is no way to home.nest.com; Google Home is all.
  _webOnly() {
    return !readSettings(this.homey.settings).issueToken;
  }

  // Whether there is any point in trying home.nest.com again.
  _nestPossible() {
    return !this._foyerForced() && !this._webOnly();
  }

  _usingFoyer() {
    return this._foyerForced() || this._webOnly() || this._mode === 'foyer';
  }

  // The cookie route requires the API key and a cookie that can sign the calls.
  _webRoute() {
    const { cookie, apiKey } = readSettings(this.homey.settings);
    return Boolean(apiKey) && hasWebCookies(cookie);
  }

  _foyerClient(client) {
    if (!this._foyer || this._foyer.nestClient !== client) {
      const { issueToken, apiKey } = readSettings(this.homey.settings);
      this._foyer = new FoyerClient({
        getAccessToken: issueToken ? () => client.googleAccessToken() : null,
        // The cookie is read from the client on every call, so rotations from the
        // issueToken route and from Google Home end up in the same jar.
        web: this._webRoute() ? {
          apiKey,
          getCookie: () => client.cookie,
          onSetCookies: (setCookies) => client.absorbSetCookies(setCookies),
        } : null,
        log: (...args) => this.log('[googlehome]', ...args),
      });
      this._foyer.nestClient = client;
    }
    return this._foyer;
  }

  // One round against Google Home: the device list when it is stale, the state every
  // time. Throws on error, like _launch and _listen, so the loop handles it alike.
  async _pollFoyer(client) {
    const foyer = this._foyerClient(client);

    if (this._foyerDevices.length === 0 || Date.now() - this._foyerDevicesAt > FOYER_DEVICES_INTERVAL_MS) {
      const devices = (await foyer.devices()).filter(isProtect);
      this._foyerDevices = devices;
      this._foyerDevicesAt = Date.now();
      // Home/Away is not in Foyer yet. Unknown is more honest than letting the last
      // known value stand as if it were fresh.
      this._away = null;
      this.log(`Google Home: ${devices.length} alarm(s) via ${foyer.via}`);
    }

    if (this._foyerDevices.length === 0) {
      this.publishFoyer(new Map());
      return;
    }

    const traits = await foyer.traits(this._foyerDevices.map((device) => device.uuid));
    this.publishFoyer(traits);
  }

  publishFoyer(traits) {
    const serials = new Map(Object.entries(this.homey.settings.get(SETTING_DEVICE_KEYS) || {}));
    const states = new Map();

    for (const device of this._foyerDevices) {
      // If the state for a device is missing in this response, we skip it rather than
      // report it gone: a hole in one response is not a removed alarm.
      if (!traits.has(device.uuid)) {
        const objectKey = `topaz.${deviceKey(device)}`;
        const known = [...this._states.values()].find(({ state }) => state.objectKey === objectKey);
        if (known) states.set(known.state.id, known);
        continue;
      }
      const state = foyerState(device, traits.get(device.uuid), serials);
      if (!state.id) continue;
      states.set(state.id, { state, label: state.name || state.room || state.id });
    }

    this._states = states;
    this._lastUpdate = new Date().toISOString();
    this._applyAnyAlarms();
    this.protect.emit('states', this._states);
  }

  // Remembers which serial number each device key belongs to, while home.nest.com
  // still gives us both. Only writes when something is actually new.
  _rememberDeviceKeys() {
    const known = this.homey.settings.get(SETTING_DEVICE_KEYS) || {};
    const next = { ...known };
    for (const { state } of this._states.values()) {
      const key = String(state.objectKey || '').replace(/^topaz\./, '');
      if (key && state.id && next[key] !== state.id) next[key] = state.id;
    }
    if (Object.keys(next).length === Object.keys(known).length
      && Object.entries(next).every(([key, value]) => known[key] === value)) return;
    this.homey.settings.set(SETTING_DEVICE_KEYS, next);
  }

  async _launch(client) {
    const all = await client.appLaunch();
    this._whereMap = buildWhereMap(all);
    this._buckets = all.filter((b) => String(b.object_key || '').startsWith('topaz.'));
    // The structure bucket is kept apart: it carries Home/Away, and must be in the
    // revision list so a Home/Away change also wakes the subscribe.
    this._structure = all.find((b) => String(b.object_key || '').startsWith('structure.')) || null;
    this._captureStructure(all);
    this._sensorBuckets = all.filter(isSensorBucket);
    this._launchedAt = Date.now();
    this.log(`Fetched ${this._buckets.length} alarm(s)`);
    if (this._sensorBuckets.length > 0) {
      this.log(`Fetched ${this._sensorBuckets.length} temperature sensor(s)`);
      // Only the field names, not the values. Nobody working on the app has such a
      // sensor, so this is the first real insight into what the bucket contains.
      for (const bucket of this._sensorBuckets) {
        this.log(`[sensor] ${bucket.object_key} fields: ${Object.keys(bucket.value || {}).sort().join(', ')}`);
      }
    }
    this.publish();
    this.publishSensors();
  }

  // Picks the structure bucket out of a set of buckets and updates Home/Away. The
  // `away` field is the state of the home: true = away, false = home. Nest decides
  // it from phone location and motion from the mains-powered alarms. Returns true if
  // away changed, so the loop knows the devices must be updated even when no topaz
  // bucket came along.
  _captureStructure(buckets) {
    const structure = (buckets || []).find(
      (b) => String(b.object_key || '').startsWith('structure.'),
    );
    if (!structure || !structure.value) return false;
    const away = structure.value.away === true;
    if (this._away === away) return false;
    this._away = away;
    this.log(`Home/Away: ${away ? 'Away' : 'Home'}`);
    return true;
  }

  // Home/Away for the whole home, derived from structure.away. null until we have
  // heard from Nest the first time: a tile must not be written on a guess.
  isHome() {
    return this._away === null ? null : !this._away;
  }

  async _listen(client) {
    // Own abort controller so that changed settings can interrupt a subscribe that
    // would otherwise have hung for minutes more. The deadline is put on our own
    // controller, not as a competing signal: the client uses what we pass in instead
    // of its own, so without this no deadline would have been in force at all.
    this._abort = new AbortController();
    const deadline = this.homey.setTimeout(() => this._abort.abort(), SUBSCRIBE_DEADLINE_MS);

    let result;
    try {
      // The structure bucket is in the revision list so a Home/Away change also wakes
      // the subscribe; otherwise Nest would never have told us that the house became
      // away.
      // The sensor buckets are included for the same reason: without them a new
      // temperature would never wake the subscribe.
      const watched = [
        ...this._buckets,
        ...(this._structure ? [this._structure] : []),
        ...this._sensorBuckets,
      ];
      result = await client.subscribe(subscribeObjects(watched), {
        signal: this._abort.signal,
      });
    } finally {
      this.homey.clearTimeout(deadline);
    }

    if (result.timedOut || result.aborted) return;

    if (result.reauthenticated) {
      this._reauths += 1;
      // One new sign-in is normal: the JWT lasts an hour, and a subscribe can be open
      // when it expires. Several in a row means the sign-in is not sticking, and then it
      // must be treated as an error, otherwise it becomes a loop of sign-ins with only
      // seconds between them.
      if (this._reauths >= MAX_CONSECUTIVE_REAUTHS) {
        throw new Error(`Nest keeps rejecting the session (${this._reauths} times in a row)`);
      }
      this.log('Session expired while listening, signing in again');
      return;
    }

    this._reauths = 0;
    if (result.buckets.length === 0) return;

    // Separate alarm changes (topaz) from Home/Away changes (structure). A Home/Away
    // change on its own should also update the devices, since the tile is read from
    // there.
    const topazChanges = result.buckets.filter((b) => String(b.object_key || '').startsWith('topaz.'));
    const structureChanges = result.buckets.filter((b) => String(b.object_key || '').startsWith('structure.'));

    const sensorChanges = result.buckets.filter(isSensorBucket);

    let awayChanged = false;
    if (structureChanges.length) {
      this._structure = mergeBuckets(this._structure ? [this._structure] : [], structureChanges)[0];
      awayChanged = this._captureStructure(structureChanges);
    }

    // The sensors are published on their own, without touching the alarms.
    if (sensorChanges.length) {
      this._sensorBuckets = mergeBuckets(this._sensorBuckets, sensorChanges);
      this.publishSensors();
    }

    if (topazChanges.length === 0) {
      // No alarm change, but if the house went away/home the tiles must be updated.
      if (awayChanged) this.publish();
      else if (sensorChanges.length === 0) this.log(`${result.buckets.length} non-alarm change(s) received`);
      return;
    }

    this._buckets = mergeBuckets(this._buckets, topazChanges);
    this.log(`${topazChanges.length} change(s) received`);
    this.publish();
  }

  // The wait can be interrupted. Without that, new settings or a press on "fetch
  // now" would have sat unused for up to half an hour, because the loop was sleeping
  // in the retry interval after a rejected sign-in.
  _sleep(ms) {
    // A wake-up that came while the loop was busy applies to this sleep.
    if (this._wakePending) {
      this._wakePending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._wake = () => {
        this.homey.clearTimeout(this._sleepTimer);
        this._sleepTimer = null;
        this._wake = null;
        resolve();
      };
      this._sleepTimer = this.homey.setTimeout(() => {
        this._sleepTimer = null;
        this._wake = null;
        resolve();
      }, ms);
    });
  }

  // Wakes the loop if it is sleeping, otherwise the wake-up is remembered until the
  // next sleep. Without that a wake-up was lost if it came in the middle of a
  // sign-in, and the loop then went to sleep for half an hour even though new values
  // were waiting.
  wake() {
    if (this._wake) this._wake();
    else this._wakePending = true;
  }

  // ---- state out to the devices ----

  publish() {
    this._states = new Map();

    for (const bucket of this._buckets) {
      const state = parseTopaz(bucket);
      if (!state.id) continue;
      this._states.set(state.id, {
        state,
        label: deviceLabel(state, this._whereMap, whereIdOf(bucket)),
      });
    }

    this._lastUpdate = new Date().toISOString();
    this._rememberDeviceKeys();
    this._applyAnyAlarms();
    this.protect.emit('states', this._states);
  }

  // "Any alarm" is evaluated here, not per device. Seven devices each having to
  // agree on who was last out would require them to talk to each other; the app
  // already sees the whole house in one overview.
  _applyAnyAlarms() {
    const entries = [...this._states.values()];
    const current = combinedAlarms(entries.map(({ state }) => state));

    // The first reading is a starting point, not an event.
    if (this._anyAlarms === null) {
      this._anyAlarms = current;
      return;
    }

    for (const hazard of ['smoke', 'co', 'heat', 'any']) {
      const before = this._anyAlarms[hazard];
      const now = current[hazard];

      if (now === true && before === false) {
        // The name of an alarm that is actually sounding now. If there are several, which
        // one is arbitrary: the card is about the house, not the device.
        const source = entries.find(({ state }) => alarms(state)[hazard] === true);
        this._anyStarted
          .trigger({ device_name: (source && source.label) || '' }, { hazard })
          .catch((error) => this.error('Could not trigger the house-wide alarm card', error));
      } else if (now === false && before === true) {
        this._anyStopped
          .trigger({}, { hazard })
          .catch((error) => this.error('Could not trigger the house-wide all-clear card', error));
      }

      // Unknown now means we keep what we knew last, so a hole in the data does not in
      // itself become a transition next round.
      if (now !== null) this._anyAlarms[hazard] = now;
    }
  }

  states() {
    return this._states;
  }

  // Same pattern as publish(), but for the temperature sensors and on a separate
  // event, so the alarms never get a sensor handed to them.
  publishSensors() {
    this._sensorStates = new Map();

    for (const bucket of this._sensorBuckets) {
      const state = parseKryptonite(bucket);
      if (!state.id) continue;
      const label = deviceLabel(state, this._whereMap, whereIdOf(bucket));
      this._sensorStates.set(state.id, { state, label });
      // Test version: the age is what we need to set the limit for when a sensor counts
      // as dead. Temperature and battery are not secret.
      this.log(`[sensor] ${label}: ${state.temperature} °C, battery ${state.battery} %, `
        + `reported ${ageMinutes(state)} min ago`);
    }

    this.protect.emit('sensors', this._sensorStates);
  }

  sensors() {
    return this._sensorStates;
  }

  // true, false, or null before the first attempt has been made. The devices ask for
  // this when they start, since they would otherwise miss a connection transition
  // that happened before they got to listen.
  isConnected() {
    return this._connected;
  }

  // What the devices have been told, which lags isConnected() during a brief network
  // outage. true, false, or null before anything has been announced.
  devicesOnline() {
    return this._announced === undefined ? null : this._announced;
  }

  setConnected(connected, error = null) {
    this._lastError = connected ? null : (error && error.message) || 'unknown error';
    // Before the early return: a network outage that turns into a sign-in error is
    // still "disconnected", but must now show right away.
    this._updateAvailability(connected, error);
    if (this._connected === connected) return;

    this._connected = connected;
    this.log(connected ? 'Connected to Nest' : `Connection lost: ${this._lastError}`);

    if (connected) this._connectionRestored();
    else this._connectionLost();
  }

  // When the devices are to be marked unavailable; see UNAVAILABLE_GRACE_MS.
  _updateAvailability(connected, error) {
    const needsUser = Boolean(error && (error.needsUser
      || (error instanceof NestAuthError && error.retryable === false)));

    if (connected || needsUser) {
      if (this._unavailableTimer) {
        this.homey.clearTimeout(this._unavailableTimer);
        this._unavailableTimer = null;
      }
      this._announce(connected);
      return;
    }

    if (this._unavailableTimer || this._announced === false) return;
    this._unavailableTimer = this.homey.setTimeout(() => {
      this._unavailableTimer = null;
      if (this._connected === false) this._announce(false);
    }, UNAVAILABLE_GRACE_MS);
  }

  _announce(online) {
    if (this._announced === online) return;
    this._announced = online;
    this.protect.emit('connection', online);
  }

  _connectionLost() {
    if (this._offlineTimer) return;

    this._offlineSince = Date.now();
    this._offlineTimer = this.homey.setTimeout(() => {
      this._offlineTimer = null;
      // May have recovered in the meantime without the timer being cleared.
      if (this._connected) return;

      this._offlineReported = true;
      this.log(`Still disconnected after ${Math.round(OFFLINE_ALERT_MS / 60000)} min, alerting`);
      this._connectionTrigger
        .trigger({}, { state: 'offline' })
        .catch((err) => this.error('Could not trigger the connection card', err));
    }, OFFLINE_ALERT_MS);
  }

  _connectionRestored() {
    if (this._offlineTimer) {
      this.homey.clearTimeout(this._offlineTimer);
      this._offlineTimer = null;
    }

    const downMs = this._offlineSince ? Date.now() - this._offlineSince : 0;
    this._offlineSince = null;

    // Only if you were actually notified about the outage. Good news about a problem
    // you never heard of is just noise.
    if (!this._offlineReported) {
      if (downMs > 0) this.log(`Back after ${Math.round(downMs / 1000)}s, too short to alert`);
      return;
    }

    this._offlineReported = false;
    this._connectionTrigger
      .trigger({}, { state: 'online' })
      .catch((err) => this.error('Could not trigger the connection card', err));
  }

  // Everything the settings page needs, in one call.
  status() {
    const { issueToken, cookie, apiKey } = readSettings(this.homey.settings);
    const problems = validate({ issueToken, cookie, apiKey });

    return {
      configured: problems.length === 0,
      problems,
      connected: this._connected,
      lastError: this._lastError,
      lastUpdate: this._lastUpdate,
      // Since the notification is delayed, the page must be able to show that something
      // is wrong right now even if the phone has not been told yet.
      offlineSince: this._offlineSince ? new Date(this._offlineSince).toISOString() : null,
      offlineReported: this._offlineReported,
      // Visible in the settings, so a user with USER_LOGGED_OUT can see whether the
      // rotation actually ran its course up to the outage.
      cookieRotations: this._cookieRotations,
      cookieRotatedAt: this._cookieRotatedAt,
      // 'nest' or 'googlehome', so a diagnostics report shows which way the data came
      // after the shutdown of home.nest.com.
      backend: this._usingFoyer() ? 'googlehome' : 'nest',
      // Which way into Google Home ('token' or 'cookie'), and whether the cookie route
      // is set up at all. Never the key itself.
      googleHomeVia: this._usingFoyer() && this._foyer ? this._foyer.via : null,
      googleHomeCookieRoute: this._webRoute(),
      googleHomeKey: readSettings(this.homey.settings).apiKeyOverride ? 'custom' : 'builtin',
      devices: [...this._states.values()].map(({ state, label }) => ({
        id: state.id,
        label,
        model: state.model,
        wired: state.wired,
        voltage: state.batteryMillivolt ? state.batteryMillivolt / 1000 : null,
        replaceBy: state.replaceBy,
      })),
      sensors: [...this._sensorStates.values()].map(({ state, label }) => ({
        id: state.id,
        label,
        model: state.model,
        battery: state.battery,
        lastUpdatedAt: state.lastUpdatedAt,
      })),
    };
  }

  // Used by the settings page before saving, so the user learns right away whether
  // the values work instead of wondering why it is quiet.
  //
  // With an issueToken, home.nest.com is tried first. If it does not answer, or
  // there is no issueToken, Google Home is tried via the cookie. After the shutdown
  // the latter is what decides.
  async testCredentials({ issueToken, cookie, apiKey: typedKey = '' }) {
    // An empty field means the built-in key, as elsewhere in the app.
    const apiKey = typedKey || DEFAULT_API_KEY;
    const problems = validate({ issueToken, cookie, apiKey });
    if (problems.length > 0) throw new Error(this.homey.__(`error.${problems[0]}`));

    let nestError = null;
    if (issueToken) {
      try {
        const client = new NestClient({ issueToken, cookie });
        const buckets = await client.appLaunch();
        const protects = buckets.filter((b) => String(b.object_key || '').startsWith('topaz.'));
        return { deviceCount: protects.length, via: 'nest' };
      } catch (error) {
        nestError = error;
      }
    }

    if (!apiKey || !hasWebCookies(cookie)) throw nestError;

    // Rotations from the test are not saved: the values are not saved yet, and the
    // save afterwards writes the pasted cookie anyway.
    const foyer = new FoyerClient({ web: { apiKey, getCookie: () => cookie } });
    try {
      const devices = (await foyer.devices()).filter(isProtect);
      return { deviceCount: devices.length, via: 'googlehome' };
    } catch (foyerError) {
      // If both routes reject the sign-in, the session itself is gone. Then the message
      // from the issueToken step is the one that says what the user should do ("paste
      // fresh values"); Google Home's own text does not.
      if (nestError && foyerError.auth) throw nestError;
      throw foyerError;
    }
  }

  registerFlowCards() {
    this._connectionTrigger = this.homey.flow.getTriggerCard('connection_changed');
    this._connectionTrigger.registerRunListener(
      (args, state) => args.connection_state === state.state,
    );

    this.homey.flow
      .getConditionCard('is_connected')
      // Explicitly boolean: the state is unknown until the first attempt has been made,
      // and a flow card must not get null back.
      .registerRunListener(() => this._connected === true);

    this.homey.flow
      .getActionCard('refresh_now')
      .registerRunListener(() => this.refreshNow());

    // The presence condition. The device is chosen in the card; we only read the
    // chosen alarm's tile. Explicitly === true: if the tile is still unknown, the
    // condition should answer "not present", not return null.
    this.homey.flow
      .getConditionCard('is_present')
      .registerRunListener((args) => args.device.getCapabilityValue('presence') === true);

    // The temperature sensors. Homey creates cards for "changed" and "becomes
    // higher/lower than" itself, but no condition for temperature, and "stopped
    // reporting" is the app's own concept. No measurement yet counts as not above, for
    // the same reason as above: a card must not answer null.
    this.homey.flow
      .getConditionCard('sensor_temperature_above')
      .registerRunListener((args) => {
        const value = args.device.getCapabilityValue('measure_temperature');
        return typeof value === 'number' && value > Number(args.threshold);
      });

    this.homey.flow
      .getConditionCard('sensor_is_reporting')
      .registerRunListener((args) => args.device.isReporting());

    // The warning level has no capability to hang on, since Homey does not
    // distinguish "almost" from "now". The device fires the card itself when the level
    // changes.
    // getDeviceTriggerCard, not getTriggerCard: the card has a device argument in the
    // manifest, and Homey picks the card class from which getter is used, not from the
    // manifest. As a regular trigger the signature becomes trigger(tokens, state), so
    // the device ended up in tokens, state became empty, and the hazard choice
    // disappeared. The card could thus never fire, silently.
    // Regular triggers, not device triggers: the cards have no device argument,
    // because the whole point is that it does not matter which alarm it is.
    this._anyStarted = this.homey.flow.getTriggerCard('any_alarm_started');
    this._anyStarted.registerRunListener((args, state) => args.hazard === state.hazard);

    this._anyStopped = this.homey.flow.getTriggerCard('any_alarm_stopped');
    this._anyStopped.registerRunListener((args, state) => args.hazard === state.hazard);

    this._warningTrigger = this.homey.flow.getDeviceTriggerCard('hazard_warning');
    this._warningTrigger.registerRunListener(
      (args, state) => args.hazard === state.hazard,
    );
  }

  triggerWarning(device, hazard) {
    return this._warningTrigger
      .trigger(device, {}, { hazard })
      .catch((error) => this.error('Could not trigger the alarm card', error));
  }
}

module.exports = NestProtectApp;
