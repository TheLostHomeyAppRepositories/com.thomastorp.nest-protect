'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { fetchAccessToken } = require('../lib/nest-auth');

// Google has reported wrong lifetimes before. A negative or unreadable value would
// make the token "expired" at once, and the app would re-authenticate on
// every single call: a sign-in loop against Google.

const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc'
  + '?action=issueToken&login_hint=x&client_id=y';
const COOKIE = '__Secure-3PSID=abc';

function stubFetch(body) {
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => body,
  });
  return () => { global.fetch = original; };
}

const HOUR = 3600 * 1000;

test('a missing expires_in gives a one hour lifetime', async () => {
  const restore = stubFetch({ access_token: 't' });
  try {
    const { expiresAt } = await fetchAccessToken(ISSUE_TOKEN, COOKIE);
    assert.ok(expiresAt - Date.now() > HOUR - 5000);
  } finally { restore(); }
});

test('negative, null and unreadable expires_in fall back to one hour', async () => {
  for (const value of [-1, 0, 'abc', null, undefined, NaN, {}]) {
    const restore = stubFetch({ access_token: 't', expires_in: value });
    try {
      const { expiresAt } = await fetchAccessToken(ISSUE_TOKEN, COOKIE);
      assert.ok(expiresAt - Date.now() > HOUR - 5000, `expires_in=${JSON.stringify(value)}`);
    } finally { restore(); }
  }
});

test('an absurdly large expires_in is clamped to one day', async () => {
  const restore = stubFetch({ access_token: 't', expires_in: 99999999 });
  try {
    const { expiresAt } = await fetchAccessToken(ISSUE_TOKEN, COOKIE);
    assert.ok(expiresAt - Date.now() <= 24 * HOUR + 5000);
  } finally { restore(); }
});

test('an ordinary expires_in is used as it is', async () => {
  const restore = stubFetch({ access_token: 't', expires_in: 1800 });
  try {
    const { expiresAt } = await fetchAccessToken(ISSUE_TOKEN, COOKIE);
    const left = expiresAt - Date.now();
    assert.ok(left > 1790 * 1000 && left <= 1800 * 1000);
  } finally { restore(); }
});
