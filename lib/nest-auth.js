'use strict';

// Sign-in to the old Nest API. Google removed API keys, so the only way in is a
// session cookie from a signed-in browser plus the issueToken URL that
// home.nest.com itself calls. The user has to copy both manually from DevTools.
//
// The chain is three steps, and each of them can fail in its own way:
//   1. issueToken + cookie  ->  Google access token   (60 min)
//   2. access token         ->  Nest JWT              (60 min)
//   3. JWT                  ->  session on home.nest.com
//
// Built after iMicknl/ha-nest-protect (MIT), which in turn builds on
// chrisjshull/homebridge-nest. The endpoints are undocumented and can disappear
// without notice.

const NEST_AUTH_URL_JWT = 'https://nestauthproxyservice-pa.googleapis.com/v1/issue_jwt';
const NEST_HOST = 'https://home.nest.com';

// The session key the whole sign-in rests on. If it does not survive a merge, the
// new jar is useless.
const REQUIRED_COOKIE = '__Secure-3PSID';

// Do NOT remove __Secure-3PSIDTS from the jar. It was tried in 1.3.5 and had to be
// rolled back the same day. The idea was that the cookie goes stale because we
// never call accounts.google.com/RotateCookies the way a browser does, and that
// this was why two users were signed out on the third renewal. But the cookie is
// tied to __Secure-3PSID: a session created with it requires it, and without it
// Google answers USER_LOGGED_OUT immediately. Verified with a fresh sign-in in an
// ordinary Chrome window. Sessions without the cookie exist and live for weeks,
// but that is a property of the session, not something we can produce by deleting
// a line.

// Google rejects requests without a browser-like User-Agent on issueToken.
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// The token lasts an hour. We renew with a good margin, not because it is urgent,
// but because a subscribe connection can stay open for ten minutes and should not
// break in the middle of an alarm.
const TOKEN_LIFETIME_MS = 3600 * 1000;
const RENEW_MARGIN_MS = 10 * 60 * 1000;

class NestAuthError extends Error {
  constructor(message, {
    status = null, step = null, retryable = true, code = null,
  } = {}) {
    super(message);
    this.name = 'NestAuthError';
    this.status = status;
    this.step = step;
    // Google's own error code (e.g. USER_LOGGED_OUT), for whoever wants to tell "the
    // session is over" apart from everything else without parsing free text.
    this.code = code;
    // An expired or revoked consent does not resolve by retrying. Then the app should
    // tell the user instead of hammering Google, as the old app did in March: retries
    // every 20 seconds for hours.
    this.retryable = retryable;
  }
}

// 401 and 403 mean the cookie is no longer valid. Everything else can be
// transient: network, rate limiting, a bad day at Google.
function classify(status) {
  return status !== 401 && status !== 403;
}

// Why a call failed, without including the error text. All three steps below send
// credentials in headers, and undici quotes the header value verbatim in its
// message on an invalid value: "Headers.append: "<the whole cookie>" is an invalid
// header value". That text ends up in the app log, in status().lastError and
// thereby in the settings page. The code and the name are enough to debug
// ENOTFOUND, ECONNRESET, TimeoutError and AbortError, and never carry a value.
function networkReason(error) {
  if (!error) return 'unknown';
  const cause = error.cause && (error.cause.code || error.cause.name);
  return String(error.code || cause || error.name || 'network error');
}

async function postForm(url, form, headers, timeoutMs) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// Step 1. The cookie is exchanged for a Google access token. The response also
// sets new cookie values, and they must be kept: Google rotates __Secure-3PSIDCC
// on every fetch, and a client that carries on with the old one is signed out
// after a few rounds.
// The lifetime Google states, clamped to something sensible. A missing, negative
// or absurd value would otherwise make the token "expired" right away, and the app
// would authenticate again on every single call.
function tokenLifetimeMs(expiresIn) {
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) return TOKEN_LIFETIME_MS;
  return Math.min(seconds, 24 * 3600) * 1000;
}

async function fetchAccessToken(issueToken, cookie, { timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await fetch(issueToken, {
      headers: {
        'User-Agent': USER_AGENT,
        'Sec-Fetch-Mode': 'cors',
        'X-Requested-With': 'XmlHttpRequest',
        Referer: 'https://accounts.google.com/o/oauth2/iframe',
        cookie,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new NestAuthError(`Could not reach Google (${networkReason(error)})`, { step: 'token' });
  }

  if (!response.ok) {
    throw new NestAuthError(
      `Google rejected the issue token (HTTP ${response.status})`,
      { status: response.status, step: 'token', retryable: classify(response.status) },
    );
  }

  const body = await response.json().catch(() => ({}));

  // Google answers 200 with an error body when consent has been revoked. Trusting
  // the status code alone would give an empty session that looks successful.
  if (!body.access_token) {
    const code = body.error ? String(body.error) : null;
    // USER_LOGGED_OUT means Google has ended the session itself: a password change, a
    // sign-out somewhere else, or Google's own limit. No renewal helps; only fresh
    // values do. So the message says it outright, instead of leaving the user staring
    // at a code.
    const message = code === 'USER_LOGGED_OUT'
      ? 'Google says this session is signed out (USER_LOGGED_OUT). Open Repair on one of '
        + 'the devices and paste a fresh issue token and cookie.'
      : `Google returned no access token${code ? `: ${code}` : ''}`;
    throw new NestAuthError(message, { step: 'token', retryable: false, code });
  }

  // getSetCookie exists from Node 19.7. The guard is not for today's Homey, but so
  // that a change of runtime gives an app without cookie rotation instead of an app
  // that throws on every single sign-in and never comes up.
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  const merged = mergeCookies(cookie, setCookies);
  // The merged jar is written over the user's only copy. If it lost the session key
  // along the way, the old value is better than the new one, otherwise a single odd
  // response from Google would force the user to fetch everything again from
  // DevTools.
  const finalCookie = merged.includes(`${REQUIRED_COOKIE}=`) ? merged : cookie;

  return {
    accessToken: body.access_token,
    cookie: finalCookie,
    // Which cookies Google actually replaced, names only. This is what lets a
    // diagnostics report show whether rotation happened up to a sign-out; without it
    // every USER_LOGGED_OUT is a guess.
    rotated: changedCookieNames(cookie, finalCookie),
    setCookieCount: setCookies.length,
    expiresAt: Date.now() + tokenLifetimeMs(body.expires_in),
  };
}

// Cookie string to name→value. Shared by the merge and the diff below.
function cookieJar(cookie) {
  const jar = new Map();
  for (const part of String(cookie || '').split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

// The names that were added, changed or removed between two jars. Never values:
// this ends up in logs and error reports.
function changedCookieNames(before, after) {
  const a = cookieJar(before);
  const b = cookieJar(after);
  const names = new Set([...a.keys(), ...b.keys()]);
  return [...names].filter((name) => a.get(name) !== b.get(name)).sort();
}

// Set-Cookie from Google only contains the values that changed. The rest of the
// original string must stay, otherwise we lose __Secure-3PSID.
function mergeCookies(cookie, setCookieHeaders = []) {
  const jar = cookieJar(cookie);

  for (const header of setCookieHeaders) {
    // The first segment is the value itself; the rest is Path, Domain, Expires and
    // other attributes we do not send back.
    const [pair] = String(header).split(';');
    const index = pair.indexOf('=');
    if (index === -1) continue;

    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    // Google deletes a cookie by setting it empty. Then it must leave the jar, not
    // stay behind as "name=".
    if (value === '' || value === '""') jar.delete(name);
    else jar.set(name, value);
  }

  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

// Step 2. The access token is exchanged for a Nest JWT. This is what is used as
// Basic auth against the API itself.
async function fetchJwt(accessToken, { timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await postForm(NEST_AUTH_URL_JWT, {
      embed_google_oauth_access_token: true,
      expire_after: '3600s',
      google_oauth_access_token: accessToken,
      policy_id: 'authproxy-oauth-policy',
    }, {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': USER_AGENT,
      Referer: NEST_HOST,
    }, timeoutMs);
  } catch (error) {
    throw new NestAuthError(`Could not reach the Nest authentication service (${networkReason(error)})`, { step: 'jwt' });
  }

  if (!response.ok) {
    throw new NestAuthError(
      `The Nest authentication service rejected the token (HTTP ${response.status})`,
      { status: response.status, step: 'jwt', retryable: classify(response.status) },
    );
  }

  const body = await response.json().catch(() => ({}));
  if (!body.jwt) throw new NestAuthError('The Nest authentication service returned no token', { step: 'jwt' });

  return { jwt: body.jwt, claims: body.claims || null };
}

// Step 3. The session says which user the JWT belongs to. The user id is needed in
// all later calls, and it is not the same as your Google account.
async function fetchSession(jwt, { timeoutMs = 15000 } = {}) {
  let response;
  try {
    response = await fetch(`${NEST_HOST}/session`, {
      headers: {
        Authorization: `Basic ${jwt}`,
        'User-Agent': USER_AGENT,
        cookie: `user_token=${jwt}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new NestAuthError(`Could not reach Nest (${networkReason(error)})`, { step: 'session' });
  }

  if (!response.ok) {
    throw new NestAuthError(
      `Nest rejected the session (HTTP ${response.status})`,
      { status: response.status, step: 'session', retryable: classify(response.status) },
    );
  }

  const body = await response.json().catch(() => ({}));
  if (!body.userid) throw new NestAuthError('The Nest session is missing a user id', { step: 'session' });

  return {
    userId: String(body.userid),
    // Nest states its own expiry time. It is usually an hour, but we trust the server
    // rather than compute it ourselves.
    expiresAt: body.expires_in ? Date.parse(body.expires_in) : Date.now() + TOKEN_LIFETIME_MS,
    transportUrl: (body.urls && body.urls.transport_url) || null,
  };
}

// The whole chain. Returns everything an API call needs, plus the updated cookie
// that must be saved back to the settings.
async function authenticate(issueToken, cookie, options = {}) {
  const token = await fetchAccessToken(issueToken, cookie, options);

  // The rotated cookie is saved HERE, the moment Google handed it out, not after the
  // whole chain is done. Google rotates __Secure-3PSIDCC on every token fetch and
  // eventually invalidates the previous one. If fetchJwt or fetchSession below
  // throws, the caller would otherwise never see the new cookie, and the next
  // renewal would use the old one, which Google answers with USER_LOGGED_OUT after a
  // rotation or two. Reported by a user; same fix as ha-nest-protect #555/#568.
  const changed = token.cookie !== cookie;
  // Reported every time, also when Google rotated nothing: a series of rounds
  // without rotation right before a sign-out is the very trace we are looking for.
  if (options.onExchange) {
    await options.onExchange({ changed, rotated: token.rotated, setCookieCount: token.setCookieCount });
  }
  if (options.onCookie && changed) {
    await options.onCookie(token.cookie, { rotated: token.rotated });
  }

  const { jwt } = await fetchJwt(token.accessToken, options);
  const session = await fetchSession(jwt, options);

  return {
    jwt,
    userId: session.userId,
    transportUrl: session.transportUrl,
    cookie: token.cookie,
    expiresAt: Math.min(token.expiresAt, session.expiresAt),
    // The Google token itself, for Foyer. The same token opens both routes.
    accessToken: token.accessToken,
    accessTokenExpiresAt: token.expiresAt,
  };
}

// When it is time to renew. A function of its own because it is tested without a
// network.
function needsRenewal(expiresAt, now = Date.now(), marginMs = RENEW_MARGIN_MS) {
  if (!expiresAt) return true;
  return expiresAt - now <= marginMs;
}

module.exports = {
  NestAuthError,
  NEST_HOST,
  USER_AGENT,
  RENEW_MARGIN_MS,
  authenticate,
  fetchAccessToken,
  fetchJwt,
  fetchSession,
  mergeCookies,
  changedCookieNames,
  needsRenewal,
};
