'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  clean, validate, hasIllegalHeaderChars, isValidCookie,
} = require('../lib/protect-config');
const { fetchAccessToken, fetchJwt, fetchSession } = require('../lib/nest-auth');

// The canary. If this string shows up in an error message, the whole
// Google session key has leaked into a log, settings page or pairing dialog.
const CANARY = 'SECRET_CANARY_12345';
const SECRET_COOKIE = `__Secure-3PSID=${CANARY}`;

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(127);

const ISSUE_TOKEN = 'https://accounts.google.com/o/oauth2/iframerpc'
  + '?action=issueToken&login_hint=x&client_id=y';

// ---- input ----

test('clean removes control characters but leaves cookie syntax in place', () => {
  const dirty = `${SECRET_COOKIE}${CR}${LF}; NID=511=a.b-c_d%20e; __Host-3PLSID=s.NO|s.youtube:x${NUL}${DEL}`;
  const cleaned = clean(dirty);

  assert.ok(!hasIllegalHeaderChars(cleaned), 'no control characters left');
  // Everything that is legal cookie syntax must survive.
  for (const fragment of [';', '=', ' ', '.', '-', '_', '%20', '|', ':']) {
    assert.ok(cleaned.includes(fragment), `keeps ${JSON.stringify(fragment)}`);
  }
  assert.ok(isValidCookie(cleaned), 'the session key is intact');
});

test('validate rejects a cookie with a line break with its own message', () => {
  assert.deepStrictEqual(
    validate({ issueToken: ISSUE_TOKEN, cookie: `${SECRET_COOKIE}${LF}X: y` }),
    ['brokenCookie'],
  );
  assert.deepStrictEqual(
    validate({ issueToken: ISSUE_TOKEN, cookie: `${SECRET_COOKIE}${NUL}` }),
    ['brokenCookie'],
  );
});

test('validate accepts a perfectly ordinary Nest cookie', () => {
  const real = '__Secure-3PSID=abc.; __Secure-3PAPISID=x/y-z; NID=511=A_b-c%2Fd; '
    + '__Host-3PLSID=s.NO|s.youtube:Qw.; __Secure-3PSIDCC=AIK-x_y';
  assert.deepStrictEqual(validate({ issueToken: ISSUE_TOKEN, cookie: real }), []);
});

// ---- error messages ----

function stubFetch(thrower) {
  const original = global.fetch;
  global.fetch = async (...args) => thrower(...args);
  return () => { global.fetch = original; };
}

// This is how undici actually fails on an invalid header value: the whole value is
// quoted verbatim in the message.
function headerTypeError(value) {
  const error = new TypeError(`Headers.append: "${value}" is an invalid header value.`);
  return error;
}

test('the cookie does not leak when the Google call fails', async () => {
  const restore = stubFetch(() => { throw headerTypeError(`${SECRET_COOKIE}${LF}X: y`); });
  try {
    await fetchAccessToken(ISSUE_TOKEN, SECRET_COOKIE);
    assert.fail('should have thrown');
  } catch (error) {
    assert.ok(!error.message.includes(CANARY), 'no cookie in the message');
    assert.ok(!String(error.stack).includes(CANARY), 'no cookie in the stack');
    assert.match(error.message, /Could not reach Google/);
  } finally {
    restore();
  }
});

test('the access token does not leak when the JWT call fails', async () => {
  const token = `ya29.${CANARY}`;
  const restore = stubFetch(() => { throw headerTypeError(`Bearer ${token}`); });
  try {
    await fetchJwt(token);
    assert.fail('should have thrown');
  } catch (error) {
    assert.ok(!error.message.includes(CANARY), 'no access token in the message');
    assert.ok(!String(error.stack).includes(CANARY), 'no access token in the stack');
  } finally {
    restore();
  }
});

test('the JWT does not leak when the session call fails', async () => {
  const jwt = `g.0.${CANARY}`;
  const restore = stubFetch(() => { throw headerTypeError(`Basic ${jwt}`); });
  try {
    await fetchSession(jwt);
    assert.fail('should have thrown');
  } catch (error) {
    assert.ok(!error.message.includes(CANARY), 'no JWT in the message');
    assert.ok(!String(error.stack).includes(CANARY), 'no JWT in the stack');
  } finally {
    restore();
  }
});

test('the error message keeps the cause code, which is what you troubleshoot with', async () => {
  const dns = new Error('getaddrinfo ENOTFOUND accounts.google.com');
  dns.code = 'ENOTFOUND';
  const restore = stubFetch(() => { throw dns; });
  try {
    await fetchAccessToken(ISSUE_TOKEN, SECRET_COOKIE);
    assert.fail('should have thrown');
  } catch (error) {
    assert.match(error.message, /ENOTFOUND/);
  } finally {
    restore();
  }
});

test('the cause is also read from error.cause', async () => {
  const wrapped = new TypeError('fetch failed');
  wrapped.cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const restore = stubFetch(() => { throw wrapped; });
  try {
    await fetchAccessToken(ISSUE_TOKEN, SECRET_COOKIE);
    assert.fail('should have thrown');
  } catch (error) {
    assert.match(error.message, /ECONNRESET/);
  } finally {
    restore();
  }
});
