'use strict';

// The bridge the settings page talks through. The page has no direct access to the
// app's objects, only to these.

module.exports = {
  async getStatus({ homey }) {
    return homey.app.status();
  },

  async refresh({ homey }) {
    await homey.app.refreshNow();
    return { ok: true };
  },

  // Tries the values before they are saved. Without this the user would paste
  // something almost right, save, and wonder why it is quiet: the error would
  // otherwise not show up until the app log.
  async testCredentials({ homey, body }) {
    return homey.app.testCredentials({
      issueToken: String((body && body.issueToken) || '').trim(),
      cookie: String((body && body.cookie) || '').trim(),
      apiKey: String((body && body.apiKey) || '').trim(),
    });
  },
};
