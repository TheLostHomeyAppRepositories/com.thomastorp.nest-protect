'use strict';

const Homey = require('homey');
const { toCapabilities, warnings } = require('../../lib/topaz');
const { capabilitiesFor } = require('../../lib/protect-config');
const { formatWhen } = require('../../lib/locale');

class ProtectDevice extends Homey.Device {
  async onInit() {
    this._id = String(this.getData().id);
    // Deliberately unknown, not "all quiet". If the app started while a warning was
    // already in progress, all-false would make the first reading look like a new
    // transition and fire the card although nothing had happened.
    this._warnings = null;

    // The app holds one connection for all the devices. We listen instead of fetching
    // ourselves.
    // The updates are queued. If two consecutive responses from Nest arrive close
    // enough together, two _apply runs would overlap, and since the warning tracking
    // reads and writes the same field, one could lock itself to a stale value and
    // silence the next real warning.
    this._chain = Promise.resolve();
    this._onStates = (states) => {
      this._chain = this._chain
        .then(() => this._apply(states))
        .catch((error) => this.error('Could not update', error));
    };

    this._onConnection = (connected) => {
      if (!connected) {
        this.setUnavailable(this.homey.__('error.disconnected'))
          .catch((error) => this.error('Could not mark the device unavailable', error));
        return;
      }
      // Connected again does not mean this particular alarm is back. If it has been
      // removed from the Nest account, it should stay unavailable instead of blinking
      // available until the next reading discovers that again.
      if (this.homey.app.states().has(this._id)) {
        this.setAvailable()
          .catch((error) => this.error('Could not mark the device available', error));
      }
    };

    this.homey.app.protect.on('states', this._onStates);
    this.homey.app.protect.on('connection', this._onConnection);

    // The app may have fetched data, or lost the connection, before the device got to
    // start. Without this the device misses a transition that has already happened,
    // and stays available with old values while the app in reality has no contact.
    const known = this.homey.app.states();
    if (known.size > 0) this._onStates(known);
    else if (this.homey.app.devicesOnline() === false) this._onConnection(false);

    this.log(`${this.getName()} ready`);
  }

  async onUninit() {
    this.homey.app.protect.off('states', this._onStates);
    this.homey.app.protect.off('connection', this._onConnection);
  }

  async _apply(states) {
    const entry = states.get(this._id);

    if (!entry) {
      // The alarm is gone from the account. The device is made unavailable, not deleted:
      // removing it would take the flows it is used in with it.
      await this.setUnavailable(this.homey.__('error.deviceGone'));
      return;
    }

    await this.setAvailable();

    const { state } = entry;
    // From Google Home we know too little to add or remove capabilities. A
    // misinterpreted field there must not be able to take the Home tile and its
    // history with it.
    if (state.source !== 'foyer') await this._migrate(state);

    const caps = toCapabilities(state);

    for (const [capability, value] of Object.entries(caps)) {
      if (!this.hasCapability(capability)) continue;
      // Homey only stamps when the value actually changes, so it costs nothing to write
      // the same value again.
      await this.setCapabilityValue(capability, value)
        .catch((error) => this.error(`Could not set ${capability}`, error));
    }

    // Home/Away is house level (structure.away), not a topaz field, so it is read here
    // from the app, not from caps. Only mains-powered alarms have the tile (Nest only
    // uses them for Home/Away detection). null = not yet known.
    if (state.wired && this.hasCapability('presence')) {
      const home = this.homey.app.isHome();
      if (home !== null) {
        const before = this.getCapabilityValue('presence');
        await this.setCapabilityValue('presence', home)
          .catch((error) => this.error('Could not set presence', error));
        this._firePresence(before, home);
      }
    }

    await this._applyWarnings(state);
    await this._applyInfo(state);
    await this._applyEnergy(state);
  }

  // Flow cards for presence: fire only on the transition, and only when we actually
  // have a new boolean answer. null before (the device did not have the tile yet, or
  // no earlier reading) does not count as a transition, and an unchanged value does
  // not fire. The device trigger cards match which alarm it concerns by themselves,
  // so only the device is passed here.
  _firePresence(before, after) {
    if (typeof after !== 'boolean' || before === after || before === null) return;
    const card = after ? 'presence_detected' : 'presence_cleared';
    this.homey.flow.getDeviceTriggerCard(card).trigger(this)
      .catch((error) => this.error(`Could not fire ${card}`, error));
  }

  // The manifest has to state batteries because alarm_battery is used, and there it
  // says the battery model with its six AA. The mains-powered ones have only three,
  // as backup, so they are corrected here instead of claiming double consumption.
  async _applyEnergy(state) {
    if (state.wired === null || state.wired === undefined) return;
    const batteries = state.wired ? ['AA', 'AA', 'AA'] : ['AA', 'AA', 'AA', 'AA', 'AA', 'AA'];
    const current = this.getEnergy() || {};
    if (JSON.stringify(current.batteries) === JSON.stringify(batteries)) return;

    await this.setEnergy({ ...current, batteries })
      .catch((error) => this.error('Could not set the energy profile', error));
  }

  // Devices paired before a capability existed get it added here, instead of you
  // having to remove and pair them again: that would take the flows they are used in
  // with it.
  async _migrate(state) {
    const desired = capabilitiesFor(state);

    for (const capability of desired) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability)
        .then(() => this.log(`Added ${capability}`))
        .catch((error) => this.error(`Could not add ${capability}`, error));
    }

    // Remove capabilities that no longer belong. Specifically: alarm_motion, which has
    // been replaced by presence. Without this the old, misleading "Motion alarm" tile
    // would stay on devices paired before the change, and it was dead, because
    // auto_away was stuck. capabilitiesFor gives the whole desired set, so everything
    // outside it is safe to remove.
    for (const capability of this.getCapabilities()) {
      if (desired.includes(capability)) continue;
      await this.removeCapability(capability)
        .then(() => this.log(`Removed ${capability}`))
        .catch((error) => this.error(`Could not remove ${capability}`, error));
    }
  }

  // The warning level ("heads up") has no capability, because Homey does not
  // distinguish it from full alarm. We fire the flow card on the transition instead.
  async _applyWarnings(state) {
    const current = warnings(state);

    // The first reading after startup is a starting point, not an event.
    if (this._warnings === null) {
      this._warnings = current;
      return;
    }

    for (const hazard of ['smoke', 'co', 'heat']) {
      const before = this._warnings[hazard];
      const now = current[hazard];

      // Only a real transition from known quiet to warning counts. If either of them is
      // unknown, we do not know whether anything changed, and then we do not notify.
      if (now === true && before === false) {
        await this.homey.app.triggerWarning(this, hazard);
      }

      // Unknown now means we keep what we knew last, so a hole in the data does not in
      // itself become a transition next round.
      if (now !== null) this._warnings[hazard] = now;
    }
  }

  // Information that belongs in the device settings, not as capabilities: it almost
  // never changes and should not produce graphs.
  async _applyInfo(state) {
    // The same five checks the Nest app shows under "Last checked", so the two can be
    // compared directly when something looks odd.
    // Three outcomes, not two. A check Nest has said nothing about should show as
    // unknown, not as passed and not as failed.
    const mark = (ok) => {
      if (ok === true) return `✓ ${this.homey.__('settings.ok')}`;
      if (ok === false) return `✗ ${this.homey.__('settings.failed')}`;
      return '—';
    };
    const checks = state.checks || {};

    // Local time, not ISO. This is read by a person who wants to know whether it was
    // recent, not by a machine.
    const when = (iso) => formatWhen(iso, this.homey.i18n.getLanguage(), this.homey.clock.getTimezone());

    const wanted = {
      serial: state.id || '—',
      model: state.model || '—',
      power: this.homey.__(state.wired ? 'settings.wired' : 'settings.battery'),
      software: state.softwareVersion || '—',
      replaceBy: state.replaceBy ? state.replaceBy.slice(0, 10) : '—',
      lastTest: when(state.lastManualTest),
      lastSelfTest: when(state.lastAudioSelfTest),
      reportedAt: when(state.reportedAt),
      checkSensors: mark(checks.sensors),
      checkAlarm: mark(checks.alarm),
      checkVoice: mark(checks.voice),
      checkBattery: mark(checks.battery),
      checkWifi: mark(checks.wifi),
    };

    // Google Home does not know the serial number, model, tests or when Nest last
    // wrote something. There only what it actually reports is updated, so the rest of
    // the information from home.nest.com stays instead of becoming "—".
    const fromFoyer = ['software', 'replaceBy', 'checkBattery', 'power'];
    const changed = Object.entries(wanted)
      .filter(([key]) => state.source !== 'foyer' || fromFoyer.includes(key))
      .filter(([key, value]) => this.getSetting(key) !== value);

    if (changed.length === 0) return;
    await this.setSettings(Object.fromEntries(changed))
      .catch((error) => this.error('Could not update device info', error));
  }
}

module.exports = ProtectDevice;
