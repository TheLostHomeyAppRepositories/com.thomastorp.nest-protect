'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { fetchAccessToken } = require('../lib/nest-auth');

// Watchdog against a mistake we have already made. In 1.3.5 we removed
// __Secure-3PSIDTS from the jar, believing it went stale because we cannot
// renew it the way a browser does. It is bound to __Secure-3PSID:
// a session that was created with the cookie requires it, and without it Google
// answers USER_LOGGED_OUT at once. Rolled back the same day.
//
// The jar must be passed on exactly as the user gave it to us. We do not
// add, and we do not remove.

const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc'
  + '?action=issueToken&login_hint=x&client_id=y';

const JAR_WITH_TS = '__Secure-3PSID=a; __Secure-3PAPISID=b; NID=c; '
  + '__Host-3PLSID=d; __Secure-3PSIDCC=e; __Secure-3PSIDTS=f';

function stubFetch({ setCookie = [], body = { access_token: 't' } } = {}) {
  const original = global.fetch;
  const seen = {};
  global.fetch = async (url, options) => {
    seen.cookie = options.headers.cookie;
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => setCookie },
      json: async () => body,
    };
  };
  return { seen, restore: () => { global.fetch = original; } };
}

test('the jar is sent unchanged to Google', async () => {
  const { seen, restore } = stubFetch();
  try {
    await fetchAccessToken(ISSUE_TOKEN, JAR_WITH_TS);
    assert.strictEqual(seen.cookie, JAR_WITH_TS);
  } finally { restore(); }
});

test('__Secure-3PSIDTS is still stored when Google does not touch it', async () => {
  const { restore } = stubFetch({ setCookie: ['__Secure-3PSIDCC=rotated; Path=/'] });
  try {
    const { cookie } = await fetchAccessToken(ISSUE_TOKEN, JAR_WITH_TS);
    assert.ok(cookie.includes('__Secure-3PSIDTS=f'), cookie);
    assert.ok(cookie.includes('__Secure-3PSIDCC=rotated'), cookie);
  } finally { restore(); }
});

test('a rotated __Secure-3PSIDTS from Google is accepted', async () => {
  const { restore } = stubFetch({ setCookie: ['__Secure-3PSIDTS=new; Path=/; Secure'] });
  try {
    const { cookie, rotated } = await fetchAccessToken(ISSUE_TOKEN, JAR_WITH_TS);
    assert.ok(cookie.includes('__Secure-3PSIDTS=new'), cookie);
    assert.deepStrictEqual(rotated, ['__Secure-3PSIDTS']);
  } finally { restore(); }
});

test('a jar without the cookie does not get it invented', async () => {
  const jar = '__Secure-3PSID=a; NID=c';
  const { seen, restore } = stubFetch();
  try {
    const { cookie } = await fetchAccessToken(ISSUE_TOKEN, jar);
    assert.strictEqual(seen.cookie, jar);
    assert.ok(!cookie.includes('__Secure-3PSIDTS'), cookie);
  } finally { restore(); }
});
