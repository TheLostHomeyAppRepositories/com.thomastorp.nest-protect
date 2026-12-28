'use strict';

// Shared by the background script, the popup window and the tests. No Chrome APIs
// here, only parsing, so that what decides whether the values are right can be
// tested without a browser.

// The same requirements the app itself sets in lib/protect-config.js. The
// extension must never give the user anything the app is going to reject.
const ISSUE_TOKEN_PREFIX = 'https://accounts.google.com/o/oauth2/iframerpc';
const REQUIRED_COOKIE = '__Secure-3PSID';

function isIssueTokenUrl(url) {
  const text = String(url || '');
  if (!text.startsWith(ISSUE_TOKEN_PREFIX)) return false;
  // The page makes several iframerpc calls. Only issueToken is something the app can
  // use, and without login_hint Google does not know which account it concerns.
  return text.includes('action=issueToken')
    && text.includes('login_hint=')
    && text.includes('client_id=');
}

// The Cookie header as Chrome actually sent it on the issueToken request.
//
// The first version assembled it itself with chrome.cookies, from all the cookies
// that applied to the address. Google answered USER_LOGGED_OUT. The Google page is
// embedded in home.nest.com, and then Chrome sends only a selection of the
// cookies: that selection is what the app imitates, and it is what the manual
// method copies. Reading the header instead of guessing at it gives exactly the
// same value as DevTools.
function cookieFromHeaders(requestHeaders) {
  const header = (requestHeaders || [])
    .find((h) => h && String(h.name).toLowerCase() === 'cookie');
  return header && typeof header.value === 'string' ? header.value : '';
}

function hasSessionCookie(header) {
  return String(header || '').includes(`${REQUIRED_COOKIE}=`);
}

// home.google.com talks to Google Home (Foyer) through this address, with the
// Google cookies and the website's API key. Those are the two the app needs to
// sign in without home.nest.com, which closes on 25 January 2027.
const GOOGLE_HOME_RPC = 'https://googlehomefoyer-pa.clients6.google.com/$rpc/google.internal.home.foyer.v1.';

function isGoogleHomeRpc(url) {
  return String(url || '').startsWith(GOOGLE_HOME_RPC);
}

// The same shape requirement the app sets in lib/google-web.js.
const API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{35}$/;

function apiKeyFromHeaders(requestHeaders) {
  const header = (requestHeaders || [])
    .find((h) => h && String(h.name).toLowerCase() === 'x-goog-api-key');
  const value = header && typeof header.value === 'string' ? header.value.trim() : '';
  return API_KEY_PATTERN.test(value) ? value : '';
}

// Without issueToken the cookie must be able to sign the calls itself (SAPISIDHASH).
function hasWebCookies(header) {
  const names = cookieNames(header);
  return names.includes('SAPISID') && names.includes(REQUIRED_COOKIE);
}

// Names only, for error messages. The values must never be shown.
function cookieNames(header) {
  return String(header || '')
    .split(';')
    .map((part) => part.trim().split('=')[0])
    .filter(Boolean);
}

const shared = {
  ISSUE_TOKEN_PREFIX,
  REQUIRED_COOKIE,
  GOOGLE_HOME_RPC,
  isIssueTokenUrl,
  isGoogleHomeRpc,
  cookieFromHeaders,
  apiKeyFromHeaders,
  hasSessionCookie,
  hasWebCookies,
  cookieNames,
};

if (typeof module !== 'undefined' && module.exports) module.exports = shared;
else self.NestSetup = shared;
