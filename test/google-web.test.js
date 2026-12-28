'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const {
  sapisidHash, webAuthorization, webCookieHeader, hasWebCookies, isValidApiKey, DEFAULT_API_KEY,
} = require('../lib/google-web');
const { validate, readSettings } = require('../lib/protect-config');
const { NestClient } = require('../lib/nest-client');

const COOKIE = 'SID=s; HSID=h; SSID=ss; APISID=a; SAPISID=sap; __Secure-1PSID=p1; __Secure-3PSID=p3; '
  + '__Secure-1PAPISID=sap1; __Secure-3PAPISID=sap3; SIDCC=cc; LSID=l; __Host-1PLSID=hl; NID=n';
const API_KEY = `AIza${'x'.repeat(35)}`;
const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y';

test('SAPISIDHASH: timestamp, underscore and sha1 of "time cookie origin"', () => {
  const expected = crypto.createHash('sha1').update('1700000000 sap https://home.google.com').digest('hex');
  assert.equal(sapisidHash('sap', 'https://home.google.com', 1700000000), `1700000000_${expected}`);
});

test('the signature has one part per cookie, and skips the missing ones', () => {
  const full = webAuthorization(COOKIE, { nowSeconds: 1700000000 });
  assert.deepEqual(full.split(' ').filter((_, i) => i % 2 === 0), ['SAPISIDHASH', 'SAPISID1PHASH', 'SAPISID3PHASH']);
  assert.ok(full.includes(sapisidHash('sap1', undefined, 1700000000)), 'the 1P part is made from __Secure-1PAPISID');

  const onlyMain = webAuthorization('SAPISID=sap; __Secure-3PSID=p3', { nowSeconds: 1700000000 });
  assert.equal(onlyMain, `SAPISIDHASH ${sapisidHash('sap', undefined, 1700000000)}`);
});

test('the cookie header only has what a browser sends to clients6', () => {
  const header = webCookieHeader(COOKIE);
  assert.ok(header.startsWith('SID=s; HSID=h'));
  assert.ok(header.includes('SIDCC=cc'));
  for (const name of ['LSID', '__Host-1PLSID', 'NID']) assert.ok(!header.includes(`${name}=`), name);
});

test('the cookie route requires SAPISID and the session key', () => {
  assert.equal(hasWebCookies(COOKIE), true);
  assert.equal(hasWebCookies('__Secure-3PSID=p3'), false);
  assert.equal(hasWebCookies('SAPISID=sap'), false);
});

test('the API key is checked for shape', () => {
  assert.equal(isValidApiKey(API_KEY), true);
  assert.equal(isValidApiKey(` ${API_KEY} `), true);
  assert.equal(isValidApiKey(API_KEY.slice(0, -1)), false);
  assert.equal(isValidApiKey('AIzaSy'), false);
  assert.equal(isValidApiKey(''), false);
});

test('valid setups: issueToken + cookie, with or without key, and cookie + key alone', () => {
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: COOKIE }), []);
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: COOKIE, apiKey: API_KEY }), []);
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: API_KEY }), []);
});

test('invalid setups get a message that points to what is missing', () => {
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: '' }), ['missingIssueToken']);
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: 'AIzaSy' }), ['badApiKey']);
  // Without issueToken the cookie must be able to sign: one from a Chrome capture without SAPISID will not do.
  assert.deepEqual(validate({ issueToken: '', cookie: '__Secure-3PSID=p3', apiKey: API_KEY }), ['badWebCookie']);
  // With issueToken SAPISID is not required; the home.nest.com route does not need it.
  assert.deepEqual(validate({ issueToken: ISSUE_TOKEN, cookie: '__Secure-3PSID=p3', apiKey: API_KEY }), []);
});

test('cookies Google sets on the cookie route are stored in the same jar', async () => {
  const saved = [];
  const client = new NestClient({
    issueToken: '', cookie: COOKIE, onCredentials: async (update) => saved.push(update),
  });
  await client.absorbSetCookies(['SIDCC=new; Path=/; Domain=.google.com', '__Secure-3PSIDCC=new3; Secure']);
  assert.ok(client.cookie.includes('SIDCC=new'));
  assert.ok(client.cookie.includes('__Secure-3PSID=p3'), 'the session key stays');
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].rotated, ['SIDCC', '__Secure-3PSIDCC']);

  // An unchanged jar is not written.
  await client.absorbSetCookies(['SIDCC=new; Path=/']);
  assert.equal(saved.length, 1);

  // If Google deletes the session key, the old jar is kept.
  await client.absorbSetCookies(['__Secure-3PSID=; Max-Age=0']);
  assert.ok(client.cookie.includes('__Secure-3PSID=p3'));
  assert.equal(saved.length, 1);
});

test('the built-in key is used when the field is empty, and a custom key wins', () => {
  assert.equal(isValidApiKey(DEFAULT_API_KEY), true);
  const settings = (values) => ({ get: (key) => values[key] });

  const builtin = readSettings(settings({ cookie: COOKIE }));
  assert.equal(builtin.apiKey, DEFAULT_API_KEY);
  assert.equal(builtin.apiKeyOverride, '', 'the forms do not show the built-in one');

  const custom = readSettings(settings({ cookie: COOKIE, googleApiKey: ` ${API_KEY} ` }));
  assert.equal(custom.apiKey, API_KEY);
  assert.equal(custom.apiKeyOverride, API_KEY);

  // With the built-in key the cookie alone is enough for pure Google Home mode.
  assert.deepEqual(validate({ issueToken: '', cookie: COOKIE, apiKey: builtin.apiKey }), []);
});

