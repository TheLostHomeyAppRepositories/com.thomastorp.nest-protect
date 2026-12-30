'use strict';

const Homey = require('homey');
const {
  capabilitiesFor, readSettings, validate,
  SETTING_ISSUE_TOKEN, SETTING_COOKIE, SETTING_API_KEY,
} = require('../../lib/protect-config');

// The alarms are already in the app's state when pairing opens, since the loop
// started at startup. So pairing fetches nothing itself, it only waits for the
// first fetch to finish.
const WAIT_TIMEOUT_MS = 30000;

class ProtectDriver extends Homey.Driver {
  async onInit() {
    this.log('Nest Protect driver started');
  }

  // Repair: a new sign-in to Nest, started from the device itself.
  //
  // Homey offers Repair when the device is unavailable, which is exactly when the
  // cookie has expired. The credentials are app-global, so this restores all the
  // alarms at once; the view says so, so nobody thinks they have to do it once
  // per alarm.
  async onRepair(session, device) {
    this.log(`Repair started from ${device.getName()}`);

    // Both values are filled in beforehand. The first version left the cookie field
    // empty to avoid sending the secret out to the UI, but then it looked as if the
    // credentials had been deleted, and pressing Save gave "The cookie is missing",
    // which reinforced the impression. The settings page shows it anyway, so the gain
    // was imagined and the confusion real.
    session.setHandler('getCredentials', async () => {
      // Only a key the user has entered. The built-in one is not shown, so an empty
      // field still means "use the built-in one".
      const { issueToken, cookie, apiKeyOverride } = readSettings(this.homey.settings);
      return { issueToken, cookie, apiKey: apiKeyOverride };
    });

    session.setHandler('testCredentials', async (input) => this.homey.app.testCredentials({
      issueToken: String((input && input.issueToken) || '').trim(),
      cookie: String((input && input.cookie) || '').trim(),
      apiKey: String((input && input.apiKey) || '').trim(),
    }));

    session.setHandler('saveCredentials', async (input) => {
      const current = readSettings(this.homey.settings);
      const issueToken = String((input && input.issueToken) || '').trim() || current.issueToken;
      // A blank field means keep, not delete. A repair must never be able to leave
      // things worse than they were when it was opened.
      const cookie = String((input && input.cookie) || '').trim() || current.cookie;
      const apiKey = String((input && input.apiKey) || '').trim() || current.apiKeyOverride;

      // The same validation the app itself uses, so a truncated paste is stopped here
      // rather than being saved and failing silently a minute later.
      const problems = validate({ issueToken, cookie, apiKey: apiKey || current.apiKey });
      if (problems.length > 0) throw new Error(this.homey.__(`error.${problems[0]}`));

      // The key first: every write makes the app reconnect, and the last one must have
      // all the values in place.
      if (apiKey !== current.apiKeyOverride) await this.homey.settings.set(SETTING_API_KEY, apiKey);
      await this.homey.settings.set(SETTING_ISSUE_TOKEN, issueToken);
      await this.homey.settings.set(SETTING_COOKIE, cookie);
      this.log('New credentials saved from repair');
      return { ok: true };
    });
  }

  async onPairListDevices() {
    const app = this.homey.app;

    // Without settings there is nothing to wait for. The first version still waited
    // out the whole timeout before saying so, so those who tried to add devices before
    // the setup was done watched a spinner for 30 seconds, and only got the message
    // when they thought the app had hung.
    if (!app.status().configured) throw new Error(this.homey.__('error.notConfigured'));

    const states = await this._waitForStates(app);

    if (states.size === 0) throw new Error(this._explainEmpty(app));

    this.log(`Pairing found ${states.size} alarm(s)`);

    return [...states.values()].map(({ state, label }) => ({
      name: label,
      data: {
        // The serial number follows the device through changes of name, room and network,
        // so Homey recognises it as the same physical device.
        id: state.id,
      },
      capabilities: capabilitiesFor(state),
      settings: {
        serial: state.id,
        model: state.model || '—',
        power: this.homey.__(state.wired ? 'settings.wired' : 'settings.battery'),
      },
    }));
  }

  // Why the list is empty, phrased so the user knows what to do. The technical cause
  // belongs in the log, not in a dialog in the middle of pairing.
  _explainEmpty(app) {
    const status = app.status();

    if (!status.configured) return this.homey.__('error.notConfigured');

    if (!status.connected) {
      if (status.lastError) this.error(`Pairing without a connection: ${status.lastError}`);
      return this.homey.__('error.pairNoConnection');
    }

    return this.homey.__('error.noDevices');
  }

  // Waits for the app to publish, instead of polling. If it has already published,
  // we know the answer right away and do not need to wait at all.
  _waitForStates(app) {
    const known = app.states();
    if (known.size > 0) return Promise.resolve(known);
    if (app.status().lastUpdate) return Promise.resolve(known);

    return new Promise((resolve) => {
      let settled = false;

      const finish = (states) => {
        if (settled) return;
        settled = true;
        app.protect.off('states', onStates);
        this.homey.clearTimeout(timer);
        resolve(states);
      };

      const onStates = (states) => finish(states);
      // Without cleanup here every cancelled pairing would leave a listener behind.
      const timer = this.homey.setTimeout(() => finish(app.states()), WAIT_TIMEOUT_MS);

      app.protect.on('states', onStates);
    });
  }
}

module.exports = ProtectDriver;
