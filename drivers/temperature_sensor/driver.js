'use strict';

const Homey = require('homey');

// The same waiting as for the alarms: the app has usually fetched everything
// before pairing opens, and otherwise we wait for the first fetch instead of
// fetching ourselves.
const WAIT_TIMEOUT_MS = 30000;

class TemperatureSensorDriver extends Homey.Driver {
  async onInit() {
    this.log('Nest Temperature Sensor driver started');
  }

  async onPairListDevices() {
    const app = this.homey.app;

    if (!app.status().configured) throw new Error(this.homey.__('error.notConfigured'));

    const sensors = await this._waitForSensors(app);

    if (sensors.size === 0) {
      const status = app.status();
      if (!status.connected) throw new Error(this.homey.__('error.pairNoConnection'));
      throw new Error(this.homey.__('error.noSensors'));
    }

    this.log(`Pairing found ${sensors.size} temperature sensor(s)`);

    return [...sensors.values()].map(({ state, label }) => ({
      name: label,
      data: { id: state.id },
      settings: {
        serial: state.id,
        model: state.model || '—',
      },
    }));
  }

  // If the app has already published, the answer is ready. Otherwise we wait for the
  // event, with a deadline so pairing does not hang.
  _waitForSensors(app) {
    const known = app.sensors();
    if (known.size > 0 || app.status().lastUpdate) return Promise.resolve(known);

    return new Promise((resolve) => {
      let settled = false;

      const finish = (sensors) => {
        if (settled) return;
        settled = true;
        app.protect.off('sensors', onSensors);
        this.homey.clearTimeout(timer);
        resolve(sensors);
      };

      const onSensors = (sensors) => finish(sensors);
      const timer = this.homey.setTimeout(() => finish(app.sensors()), WAIT_TIMEOUT_MS);

      app.protect.on('sensors', onSensors);
    });
  }
}

module.exports = TemperatureSensorDriver;
