'use strict';

const Homey = require('homey');
const { isStale } = require('../../lib/kryptonite');
const { formatWhen } = require('../../lib/locale');

// How often the sensor checks whether the measurement has become too old. Nest
// does not say when a sensor dies, so without a check of its own a sensor with a
// flat battery would stay available with a frozen temperature forever.
const STALE_CHECK_MS = 10 * 60 * 1000;

class TemperatureSensorDevice extends Homey.Device {
  async onInit() {
    this._id = String(this.getData().id);
    this._state = null;
    this._connected = true;
    // Whether the sensor was last judged silent. null = not judged yet, so the first
    // judgement after startup becomes a starting point and not a transition. Without
    // that a sensor that was already dead would fire "stopped reporting" at every
    // restart of the app.
    this._stale = null;

    // Queued, as for the alarms: two close updates must not overlap.
    this._chain = Promise.resolve();
    this._onSensors = (sensors) => {
      this._chain = this._chain
        .then(() => this._apply(sensors))
        .catch((error) => this.error('Could not update', error));
    };

    this._onConnection = (connected) => {
      this._connected = connected;
      // No cards from here. Right after a long outage the measurement we have is old
      // because we have not heard from Nest, not because the sensor is dead. New data or
      // the next timer check settles it.
      this._chain = this._chain
        .then(() => this._refreshAvailability({ fire: false }))
        .catch((error) => this.error('Could not update availability', error));
    };

    this.homey.app.protect.on('sensors', this._onSensors);
    this.homey.app.protect.on('connection', this._onConnection);

    this._staleTimer = this.homey.setInterval(() => {
      this._chain = this._chain
        .then(() => this._refreshAvailability())
        .catch((error) => this.error('Could not check staleness', error));
    }, STALE_CHECK_MS);

    // The app may have fetched data, or lost the connection, before the device started.
    if (this.homey.app.devicesOnline() === false) this._connected = false;
    const known = this.homey.app.sensors();
    if (known.size > 0) this._onSensors(known);
    else if (!this._connected) this._onConnection(false);

    this.log(`${this.getName()} ready`);
  }

  async onUninit() {
    this.homey.app.protect.off('sensors', this._onSensors);
    this.homey.app.protect.off('connection', this._onConnection);
    if (this._staleTimer) this.homey.clearInterval(this._staleTimer);
  }

  async onDeleted() {
    await this.onUninit();
  }

  async _apply(sensors) {
    const entry = sensors.get(this._id);

    if (!entry) {
      // Gone from the account. Unavailable, not deleted, so the flows remain.
      this._state = null;
      await this.setUnavailable(this.homey.__('error.deviceGone'));
      return;
    }

    this._state = entry.state;
    const { temperature, battery } = entry.state;

    // Unknown means untouched. A missing value must not become zero degrees.
    if (temperature !== null) {
      await this.setCapabilityValue('measure_temperature', temperature)
        .catch((error) => this.error('Could not set measure_temperature', error));
    }
    if (battery !== null) {
      await this.setCapabilityValue('measure_battery', battery)
        .catch((error) => this.error('Could not set measure_battery', error));
    }

    await this._applyInfo(entry.state);
    await this._refreshAvailability();
  }

  // Available only when the connection is up, the sensor exists, and the measurement
  // is not too old. Called both on new data and from the timer.
  async _refreshAvailability({ fire = true } = {}) {
    if (!this._connected) {
      await this.setUnavailable(this.homey.__('error.disconnected'));
      return;
    }
    if (!this._state) return;

    const stale = isStale(this._state) === true;
    const before = this._stale;
    // After an outage the judgement is not remembered. Otherwise an old measurement
    // right after the outage would become the starting point, and the next fresh one
    // would have fired "reporting again" for a sensor that never stopped.
    if (fire) this._stale = stale;

    if (stale) {
      if (before !== true) this.log(`${this.getName()} has not reported since ${this._state.lastUpdatedAt}`);
      if (fire && before === false) this._fire('sensor_stopped_reporting', { last_report: this.getSetting('lastReport') || '—' });
      await this.setUnavailable(this.homey.__('error.sensorStale'));
      return;
    }

    if (fire && before === true) this._fire('sensor_reporting_again');
    await this.setAvailable();
  }

  // The answer the condition card gives. An unknown report time counts as reporting,
  // as in isStale: a field Nest does not send must not make every sensor dead.
  isReporting() {
    return Boolean(this._state) && isStale(this._state) !== true;
  }

  _fire(card, tokens = {}) {
    this.homey.flow.getDeviceTriggerCard(card).trigger(this, tokens)
      .catch((error) => this.error(`Could not fire ${card}`, error));
  }

  async _applyInfo(state) {
    const when = formatWhen(state.lastUpdatedAt, this.homey.i18n.getLanguage(), this.homey.clock.getTimezone());

    const wanted = {
      serial: state.id || '—',
      model: state.model || '—',
      lastReport: when,
    };

    const changed = Object.entries(wanted)
      .filter(([key, value]) => this.getSetting(key) !== value);

    if (changed.length === 0) return;
    await this.setSettings(Object.fromEntries(changed))
      .catch((error) => this.error('Could not update device info', error));
  }
}

module.exports = TemperatureSensorDevice;
