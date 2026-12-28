'use strict';

// The settings the app lives on. All have to be fetched manually from a signed-in
// browser, so validation here is worth the trouble: a cookie pasted with its last
// character cut off otherwise gives a cryptic 400 from Google an hour later.
//
// Two valid setups:
//   issueToken + cookie (+ API key)  home.nest.com, with Google Home as a
//                                    fallback; the key opens the cookie route the
//                                    day issueToken stops working.
//   cookie + API key                 Google Home only, via the cookie route.
//                                    This is how to set up after 25.01.2027.
//
// The API key is built in (google-web.js). The setting is only an override, for
// the day Google changes the key.

const { hasWebCookies, isValidApiKey, DEFAULT_API_KEY } = require('./google-web');

const SETTING_ISSUE_TOKEN = 'issueToken';
const SETTING_COOKIE = 'cookie';
const SETTING_API_KEY = 'googleApiKey';

// The capabilities every Protect gets. Presence comes in addition, and only on
// mains-powered devices: battery-powered ones let the sensor sleep, and the
// capability would stay false forever and look broken.
//
// The list lives here because both the driver (at pairing) and the device (when
// upgrading older devices) need it. The order is the same as in the manifest.
const BASE_CAPABILITIES = [
  'alarm_smoke',
  'alarm_co',
  'alarm_heat',
  'alarm_battery',
  'alarm_tamper',
  'alarm_manual_test',
  'measure_voltage',
];

function capabilitiesFor(state) {
  return state.wired ? [...BASE_CAPABILITIES, 'presence'] : [...BASE_CAPABILITIES];
}

// The cookie is worthless without the session key. The other values vary with how
// the user is signed in, but without this one there is no point in trying.
const REQUIRED_COOKIE = '__Secure-3PSID';

function isValidIssueToken(value) {
  const text = String(value || '').trim();
  if (!text.startsWith('https://accounts.google.com/o/oauth2/iframerpc')) return false;
  // Without login_hint Google does not know which account it concerns, and answers
  // with a token for the wrong user or none at all.
  return text.includes('login_hint=') && text.includes('client_id=');
}

function isValidCookie(value) {
  return String(value || '').includes(`${REQUIRED_COOKIE}=`);
}

// Characters that cannot appear in an HTTP header value. Everything else gets
// through: semicolon, equals sign, space, period, underscore, hyphen and percent
// encoding are perfectly normal cookie syntax and must not be rejected.
//
// Worth rejecting rather than just stripping: a line break in the middle of a
// cookie usually means the paste was truncated, and then it is better to say so
// than to connect with half a key.
// eslint-disable-next-line no-control-regex
const ILLEGAL_HEADER_CHARS = /[\u0000-\u001F\u007F]/;

function hasIllegalHeaderChars(value) {
  return ILLEGAL_HEADER_CHARS.test(String(value || ''));
}

// What is missing, phrased so it can be shown straight to the user.
function validate({ issueToken, cookie, apiKey }) {
  const problems = [];
  const hasToken = Boolean(String(issueToken || '').trim());
  const hasKey = Boolean(String(apiKey || '').trim());

  // Without issueToken the API key has to carry the sign-in alone.
  if (!hasToken && !hasKey) problems.push('missingIssueToken');
  else if (hasToken && !isValidIssueToken(issueToken)) problems.push('badIssueToken');
  if (hasKey && !isValidApiKey(apiKey)) problems.push('badApiKey');

  if (!String(cookie || '').trim()) problems.push('missingCookie');
  // The order is deliberate: a cookie with a line break in it is usually a truncated
  // paste, and that message is more to the point than "missing the session key".
  else if (hasIllegalHeaderChars(String(cookie).trim())) problems.push('brokenCookie');
  else if (!isValidCookie(cookie)) problems.push('badCookie');
  // Google Home only: then the cookie must be able to sign the calls itself.
  else if (!hasToken && !hasWebCookies(cookie)) problems.push('badWebCookie');

  return problems;
}

// Control characters are removed before the values are used. A cookie copied from
// DevTools easily picks up a line break, and a line break in an HTTP header is not
// just invalid: the error message from fetch quotes the whole value back, that is
// the whole Google session key, straight into the log and the settings page.
function clean(value) {
  // eslint-disable-next-line no-control-regex
  return String(value || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

function readSettings(settings) {
  return {
    issueToken: clean(settings.get(SETTING_ISSUE_TOKEN)),
    cookie: clean(settings.get(SETTING_COOKIE)),
    // The key actually used, and whatever the user may have entered. The forms only
    // show the latter, so an empty field means "built-in".
    apiKey: clean(settings.get(SETTING_API_KEY)) || DEFAULT_API_KEY,
    apiKeyOverride: clean(settings.get(SETTING_API_KEY)),
  };
}

// Exponential backoff for reconnecting. Starts quickly, because most outages are
// momentary network hiccups, and caps at five minutes so a downtime at Google does
// not turn into hammering retries.
const BACKOFF_START_MS = 5000;
const BACKOFF_MAX_MS = 5 * 60 * 1000;

function backoffMs(attempt) {
  return Math.min(BACKOFF_START_MS * (2 ** Math.max(0, attempt - 1)), BACKOFF_MAX_MS);
}

module.exports = {
  SETTING_ISSUE_TOKEN,
  SETTING_COOKIE,
  SETTING_API_KEY,
  BASE_CAPABILITIES,
  capabilitiesFor,
  REQUIRED_COOKIE,
  BACKOFF_START_MS,
  BACKOFF_MAX_MS,
  clean,
  hasIllegalHeaderChars,
  isValidIssueToken,
  isValidCookie,
  validate,
  readSettings,
  backoffMs,
};
