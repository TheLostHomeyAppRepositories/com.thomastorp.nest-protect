'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  isIssueTokenUrl, cookieFromHeaders, hasSessionCookie, cookieNames,
} = require('../browser-extension/shared');
const shared = require('../browser-extension/shared');
const config = require('../lib/protect-config');

const TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken'
  + '&response_type=token%20id_token&login_hint=AJDLj6example&client_id=733249279899-example.apps.googleusercontent.com'
  + '&origin=https%3A%2F%2Fhome.nest.com&scope=openid%20profile%20email';

test('catches the issueToken call', () => {
  assert.equal(isIssueTokenUrl(TOKEN), true);
});

// The page makes several iframerpc calls. Catching one of the others would give the
// user a value the app rejects, or worse, one that looks right and fails later.
test('ignores other iframerpc calls', () => {
  assert.equal(isIssueTokenUrl(TOKEN.replace('action=issueToken', 'action=checkOrigin')), false);
  assert.equal(isIssueTokenUrl(TOKEN.replace(/login_hint=[^&]+&/, '')), false);
  assert.equal(isIssueTokenUrl('https://example.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y'), false);
  assert.equal(isIssueTokenUrl(undefined), false);
});

// The header is taken unchanged. Rebuilding it from chrome.cookies gave
// USER_LOGGED_OUT, because the browser only sends a subset in an embedded page.
test('the cookie is taken exactly as it was sent', () => {
  const sent = 'SSID=a; __Secure-3PSID=b.c=; __Secure-3PSIDTS=sidts-x';
  const headers = [
    { name: 'User-Agent', value: 'Chrome' },
    { name: 'Cookie', value: sent },
  ];
  assert.equal(cookieFromHeaders(headers), sent);
  assert.equal(cookieFromHeaders([{ name: 'cookie', value: sent }]), sent);
});

test('no cookie header gives an empty value, not an error', () => {
  assert.equal(cookieFromHeaders([{ name: 'Accept', value: '*/*' }]), '');
  assert.equal(cookieFromHeaders(undefined), '');
});

test('the session cookie is detected, and only names are listed', () => {
  assert.equal(hasSessionCookie('SSID=a; __Secure-3PSID=b'), true);
  assert.equal(hasSessionCookie('SSID=a'), false);
  assert.deepEqual(cookieNames('SSID=a; __Secure-3PSID=b=c; NID='), ['SSID', '__Secure-3PSID', 'NID']);
  assert.deepEqual(cookieNames(''), []);
});

// Most important: what the extension copies must pass straight through the app's own
// validation. If the two ever drift apart, this one fails.
test("the values pass the app's own validation", () => {
  const cookie = cookieFromHeaders([{ name: 'Cookie', value: 'SSID=a; __Secure-3PSID=b' }]);
  assert.deepEqual(config.validate({ issueToken: TOKEN, cookie }), []);
});

// Firefox and Chrome share all the code; only the manifest differs. If they slip
// apart, the extension works in one browser and not the other,
// with nothing failing until a user tries.
const chromeManifest = require('../browser-extension/manifest.json');
const firefoxManifest = require('../browser-extension/manifest.firefox.json');

test('the Firefox manifest has the same permissions as Chrome', () => {
  assert.deepEqual(firefoxManifest.permissions, chromeManifest.permissions);
  assert.deepEqual(firefoxManifest.host_permissions, chromeManifest.host_permissions);
  assert.deepEqual(firefoxManifest.action, chromeManifest.action);
});

// Firefox has no service worker for extensions, and there is no importScripts
// there. So shared.js has to be loaded before the background script.
test('Firefox loads shared.js before the background script', () => {
  assert.deepEqual(firefoxManifest.background, { scripts: ['shared.js', 'background.js'] });
});

// Without an id and a data collection declaration addons.mozilla.org will not sign.
test('the Firefox manifest can be signed by addons.mozilla.org', () => {
  const gecko = firefoxManifest.browser_specific_settings.gecko;
  assert.match(gecko.id, /^[^@\s]+@[^@\s]+$/);
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
});

// ---- home.google.com ----

const API_KEY = `AIza${'k'.repeat(35)}`;
const GOOGLE_URL = 'https://googlehomefoyer-pa.clients6.google.com/$rpc/google.internal.home.foyer.v1.StructuresService/GetHomeGraph';
const GOOGLE_COOKIE = 'SID=g.a000s; __Secure-3PSID=g.a000p3; SAPISID=sap/x; __Secure-1PAPISID=sap/x; __Secure-3PAPISID=sap/x';

test('catches Google Home calls from home.google.com, not other Google calls', () => {
  assert.equal(shared.isGoogleHomeRpc(GOOGLE_URL), true);
  assert.equal(shared.isGoogleHomeRpc('https://googlehomefoyer-pa.googleapis.com/google.internal.home.foyer.v1.StructuresService/GetHomeGraph'), false);
  assert.equal(shared.isGoogleHomeRpc('https://play.google.com/log'), false);
});

test('the API key is taken from the header, only with the right shape', () => {
  assert.equal(shared.apiKeyFromHeaders([{ name: 'X-Goog-Api-Key', value: API_KEY }]), API_KEY);
  assert.equal(shared.apiKeyFromHeaders([{ name: 'x-goog-api-key', value: 'AIzaSy-short' }]), '');
  assert.equal(shared.apiKeyFromHeaders([]), '');
  assert.equal(shared.apiKeyFromHeaders(undefined), '');
});

test('a cookie from home.google.com can sign the calls', () => {
  assert.equal(shared.hasWebCookies(GOOGLE_COOKIE), true);
  assert.equal(shared.hasWebCookies('__Secure-3PSID=p3; NID=n'), false);
});

test("cookie and key from home.google.com pass the app's validation without issueToken", () => {
  const cookie = shared.cookieFromHeaders([{ name: 'Cookie', value: GOOGLE_COOKIE }]);
  const apiKey = shared.apiKeyFromHeaders([{ name: 'X-Goog-Api-Key', value: API_KEY }]);
  assert.deepEqual(config.validate({ issueToken: '', cookie, apiKey }), []);
});


// The popup hides the rows with the hidden attribute, but .row sets display: flex
// and would override it. The issue token row then showed with a Copy button
// that did nothing when the capture only came from home.google.com.
test('popup: hidden beats the display of .row', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../browser-extension/popup.html'), 'utf8');
  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  for (const id of ['tokenRow', 'keyRow']) assert.match(html, new RegExp(`class="row" id="${id}"`));
});
