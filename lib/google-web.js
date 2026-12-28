'use strict';

// Sign-in the way home.google.com itself does it: the Google cookies, a signature
// made from one of them (SAPISIDHASH) and the website's API key. No issueToken
// and no home.nest.com, so this is the route that survives the shutdown on
// 25.01.2027 even if the issueToken address dies with it.
//
// Verified 13.12.2026 against googlehomefoyer-pa.clients6.google.com:
//   - the cookie the app already has from the home.nest.com capture gets in, so
//     existing users only need the API key;
//   - without an API key Google answers 403 "unregistered callers";
//   - __Secure-1PSIDTS/3PSIDTS, x-server-token and the client environment are not
//     needed.

const crypto = require('crypto');

const WEB_ORIGIN = 'https://home.google.com';

// The cookies a browser sends to clients6.google.com. The jar from the issueToken
// capture also has cookies that only apply to accounts.google.com (LSID,
// __Host-…); the browser does not send those here, and neither do we.
const WEB_COOKIES = [
  'SID', 'HSID', 'SSID', 'APISID', 'SAPISID',
  '__Secure-1PSID', '__Secure-3PSID', '__Secure-1PAPISID', '__Secure-3PAPISID',
  '__Secure-1PSIDTS', '__Secure-3PSIDTS',
  'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC',
];

// Without these the signature cannot be made, or the session does not exist.
const REQUIRED_WEB_COOKIES = ['SAPISID', '__Secure-3PSID'];

// Each signature is made from its own cookie. If one of the last two is missing,
// the signature is sent without that part, as a browser does.
const HASH_PARTS = [
  ['SAPISIDHASH', 'SAPISID'],
  ['SAPISID1PHASH', '__Secure-1PAPISID'],
  ['SAPISID3PHASH', '__Secure-3PAPISID'],
];

function cookieJar(cookie) {
  const jar = new Map();
  for (const part of String(cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

function hasWebCookies(cookie) {
  const jar = cookieJar(cookie);
  return REQUIRED_WEB_COOKIES.every((name) => jar.get(name));
}

// sha1 of "timestamp cookie origin", with the timestamp in front. Google accepts
// the signature for a while, but we make a new one for every call.
function sapisidHash(secret, origin = WEB_ORIGIN, nowSeconds = Math.floor(Date.now() / 1000)) {
  const digest = crypto.createHash('sha1').update(`${nowSeconds} ${secret} ${origin}`).digest('hex');
  return `${nowSeconds}_${digest}`;
}

function webAuthorization(cookie, { origin = WEB_ORIGIN, nowSeconds } = {}) {
  const jar = cookieJar(cookie);
  return HASH_PARTS
    .filter(([, name]) => jar.get(name))
    .map(([label, name]) => `${label} ${sapisidHash(jar.get(name), origin, nowSeconds)}`)
    .join(' ');
}

function webCookieHeader(cookie) {
  const jar = cookieJar(cookie);
  return WEB_COOKIES.filter((name) => jar.get(name)).map((name) => `${name}=${jar.get(name)}`).join('; ');
}

// The key home.google.com itself uses, taken from the page's own calls
// 13.12.2026. It is not secret: Google sends it to every browser that opens the
// page, and it grants no access on its own. Built in so that existing users move
// to the cookie route by themselves if the issueToken dies with home.nest.com,
// without having to fetch anything. If Google changes it, the user enters a new
// one in the settings, and that one wins over this.
const DEFAULT_API_KEY = 'AIzaSyCMqap8NH88PrhvoBwY1W8ChRUJRjIOJXM';

// The shape of Google's browser API keys. Only the shape is checked; whether the
// key is valid for Google Home we only know when Google answers.
const API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{35}$/;

function isValidApiKey(value) {
  return API_KEY_PATTERN.test(String(value || '').trim());
}

module.exports = {
  WEB_ORIGIN,
  WEB_COOKIES,
  REQUIRED_WEB_COOKIES,
  cookieJar,
  hasWebCookies,
  sapisidHash,
  webAuthorization,
  webCookieHeader,
  isValidApiKey,
  DEFAULT_API_KEY,
};
