'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { authenticate } = require('../lib/nest-auth');

// Reported by a user (USER_LOGGED_OUT after an hour): Google rotates
// __Secure-3PSIDCC at step 1, but the rotated cookie used to be saved only
// if step 2 (JWT) and step 3 (session) also succeeded. If one of them failed,
// the rotation was lost, and the next renewal used the outdated cookie until
// Google signed the client out. Same bug as ha-nest-protect #555/#568.

const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc'
  + '?action=issueToken&login_hint=x&client_id=y';
const OLD_COOKIE = '__Secure-3PSID=abc';

// Stubs fetch per step based on the URL. rotate=true lets step 1 set a new
// __Secure-3PSIDCC; jwtOk=false makes step 2 fail after step 1 succeeded.
function stubChain({ rotate = true, jwtOk = true } = {}) {
  const original = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('iframerpc')) {
      return {
        ok: true,
        status: 200,
        headers: { getSetCookie: () => (rotate ? ['__Secure-3PSIDCC=NEW; Path=/; Secure'] : []) },
        json: async () => ({ access_token: 't', expires_in: 3600 }),
      };
    }
    if (u.includes('issue_jwt')) {
      return {
        ok: jwtOk,
        status: jwtOk ? 200 : 500,
        headers: { getSetCookie: () => [] },
        json: async () => ({ jwt: 'J' }),
      };
    }
    // /session
    return {
      ok: true,
      status: 200,
      headers: { getSetCookie: () => [] },
      json: async () => ({ userid: 'u', urls: { transport_url: 'https://transport' } }),
    };
  };
  return () => { global.fetch = original; };
}

test('a rotated cookie is saved even if the JWT step fails afterwards', async () => {
  const restore = stubChain({ rotate: true, jwtOk: false });
  let saved = null;
  try {
    await assert.rejects(
      authenticate(ISSUE_TOKEN, OLD_COOKIE, { onCookie: async (c) => { saved = c; } }),
      /Nest authentication service/,
    );
  } finally { restore(); }
  // The crucial part: the cookie was saved BEFORE the error, not lost with it.
  assert.ok(saved, 'onCookie was called');
  assert.ok(saved.includes('__Secure-3PSIDCC=NEW'), 'got the rotated value');
  assert.ok(saved.includes('__Secure-3PSID=abc'), 'kept the original session cookie');
});

test('a rotated cookie is also saved on full success', async () => {
  const restore = stubChain({ rotate: true, jwtOk: true });
  let saved = null;
  try {
    const res = await authenticate(ISSUE_TOKEN, OLD_COOKIE, { onCookie: async (c) => { saved = c; } });
    assert.ok(res.cookie.includes('__Secure-3PSIDCC=NEW'));
  } finally { restore(); }
  assert.ok(saved && saved.includes('__Secure-3PSIDCC=NEW'));
});

test('no rotation → onCookie is not called', async () => {
  const restore = stubChain({ rotate: false, jwtOk: true });
  let called = false;
  try {
    await authenticate(ISSUE_TOKEN, OLD_COOKIE, { onCookie: async () => { called = true; } });
  } finally { restore(); }
  assert.equal(called, false);
});

// --- 1.3.4: instrumentation and a clear USER_LOGGED_OUT ---

const { changedCookieNames, fetchAccessToken } = require('../lib/nest-auth');

test('changedCookieNames gives only names, sorted, never values', () => {
  const before = '__Secure-3PSID=a; __Secure-3PSIDCC=old; NID=1';
  const after = '__Secure-3PSID=a; __Secure-3PSIDCC=new; NID=1; __Secure-3PSIDTS=ts';
  assert.deepEqual(changedCookieNames(before, after), ['__Secure-3PSIDCC', '__Secure-3PSIDTS']);
  assert.deepEqual(changedCookieNames(before, before), []);
  // removed also counts as changed
  assert.deepEqual(changedCookieNames(before, '__Secure-3PSID=a; NID=1'), ['__Secure-3PSIDCC']);
});

test('fetchAccessToken reports which cookies rotated', async () => {
  const restore = stubChain({ rotate: true, jwtOk: true });
  try {
    const token = await fetchAccessToken(ISSUE_TOKEN, OLD_COOKIE);
    assert.deepEqual(token.rotated, ['__Secure-3PSIDCC']);
    assert.equal(token.setCookieCount, 1);
  } finally { restore(); }
});

test('onExchange is also called when Google did not rotate anything', async () => {
  const restore = stubChain({ rotate: false, jwtOk: true });
  const seen = [];
  try {
    await authenticate(ISSUE_TOKEN, OLD_COOKIE, {
      onExchange: async (info) => { seen.push(info); },
      onCookie: async () => { throw new Error('must not be called without a change'); },
    });
  } finally { restore(); }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].changed, false);
  assert.deepEqual(seen[0].rotated, []);
  assert.equal(seen[0].setCookieCount, 0);
});

test('USER_LOGGED_OUT explains that the user has to repair', async () => {
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    headers: { getSetCookie: () => [] },
    json: async () => ({ error: 'USER_LOGGED_OUT' }),
  });
  try {
    await assert.rejects(
      fetchAccessToken(ISSUE_TOKEN, OLD_COOKIE),
      (err) => err.code === 'USER_LOGGED_OUT'
        && err.retryable === false
        && /Repair/.test(err.message)
        && /USER_LOGGED_OUT/.test(err.message),
    );
  } finally { global.fetch = original; }
});
