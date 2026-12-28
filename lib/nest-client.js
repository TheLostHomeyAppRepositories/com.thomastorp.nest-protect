'use strict';

// The client for the old Nest API. Two calls carry the whole app:
//
//   app_launch  fetches everything anew and says which transport host we belong
//               to. Run once at startup.
//   subscribe   holds a connection open until something changes. This is the
//               reason the app exists: the alarm arrives the same second the
//               detector sounds, not at the next poll.

const {
  NEST_HOST, USER_AGENT, NestAuthError, authenticate, fetchAccessToken, needsRenewal,
  mergeCookies, changedCookieNames,
} = require('./nest-auth');

// The buckets we ask for. `topaz` is the alarms, `where` is the room names Nest
// uses when the device has not been given a name of its own, and `structure` is
// the home, where Home/Away lives (the field `away`). Verified against Nest's own
// Activity History 2026-11-21: structure.away followed Home/Away, while the topaz
// field home_away_input is only "takes part in Home/Away detection" per alarm.
// `kryptonite` is the Nest Temperature Sensor; an account without any just gets
// none.
const BUCKET_TYPES = ['topaz', 'where', 'structure', 'kryptonite'];

// Nest keeps the subscribe connection open until something happens, and closes it
// itself after a couple of minutes if all is quiet. We give it a good margin over
// that and let the server side set the pace.
const SUBSCRIBE_TIMEOUT_MS = 600 * 1000;

class NestClient {
  constructor({
    issueToken, cookie, log = () => {}, onCredentials = null,
  }) {
    this._issueToken = issueToken;
    this._cookie = cookie;
    this._log = log;
    // Google rotates the cookie at every sign-in. The app saves it back to the
    // settings through this callback.
    this._onCredentials = onCredentials;
    this._session = null;
  }

  get userId() {
    return this._session ? this._session.userId : null;
  }

  get transportUrl() {
    return this._session ? this._session.transportUrl : null;
  }

  // A valid session, or a new one. All calls go through this.
  async session() {
    if (this._session && !needsRenewal(this._session.expiresAt)) return this._session;

    this._log('Signing in to Nest');

    // Saved the moment Google rotates the cookie, through onCookie, not after the
    // whole chain is done. If the JWT or session step fails afterwards, a late save
    // would lose the rotation, and the next renewal would use the old cookie, which
    // Google eventually answers with USER_LOGGED_OUT.
    const persistCookie = async (cookie, { rotated = [] } = {}) => {
      this._cookie = cookie;
      try {
        if (this._onCredentials) await this._onCredentials({ cookie, rotated });
      } catch (error) {
        // A failed write must not topple the sign-in: the value lives in memory for this
        // session anyway, and the next rotation tries again.
        this._log('Could not save the rotated cookie', error && error.message);
      }
    };

    // Logged every round, also without rotation. If Google stops rotating some rounds
    // before a USER_LOGGED_OUT, it shows in the diagnostics report, and that
    // separates "Google ended the session" from "we lost something".
    const reportExchange = ({ changed, rotated, setCookieCount }) => {
      if (!changed) {
        this._log(`Token fetched, no cookie rotated (${setCookieCount} Set-Cookie from Google)`);
      }
    };

    const session = await authenticate(this._issueToken, this._cookie, {
      onCookie: persistCookie,
      onExchange: reportExchange,
    });
    this._session = session;
    this._google = { accessToken: session.accessToken, expiresAt: session.accessTokenExpiresAt };

    // The host is logged because Nest moves us between them and it is useful when
    // debugging. The user id is kept out: it identifies the account, and logs end up
    // in error reports.
    this._log(`Signed in to ${session.transportUrl}`);
    return session;
  }

  // Just the Google access token, without the Nest session from home.nest.com. This
  // is what Foyer (Google Home) needs, and it must work even the day
  // home.nest.com/session no longer answers. Same cookie saving as session().
  async googleAccessToken() {
    if (this._google && !needsRenewal(this._google.expiresAt)) return this._google.accessToken;

    const token = await fetchAccessToken(this._issueToken, this._cookie);
    if (token.cookie !== this._cookie) {
      this._cookie = token.cookie;
      try {
        if (this._onCredentials) await this._onCredentials({ cookie: token.cookie, rotated: token.rotated });
      } catch (error) {
        this._log('Could not save the rotated cookie', error && error.message);
      }
    } else {
      this._log(`Token fetched, no cookie rotated (${token.setCookieCount} Set-Cookie from Google)`);
    }
    this._google = { accessToken: token.accessToken, expiresAt: token.expiresAt };
    return token.accessToken;
  }

  // The cookie as it stands now, with Google's latest rotations. The cookie route to
  // Google Home reads it on every call.
  get cookie() {
    return this._cookie;
  }

  // Cookies Google set on a call outside the issueToken chain, such as the cookie
  // route to Google Home. Merged and saved the same way as a rotation, so the same
  // jar serves both routes.
  async absorbSetCookies(setCookies) {
    const merged = mergeCookies(this._cookie, setCookies);
    // Same safeguard as with issueToken: if the jar loses the session key, the old one is kept.
    if (merged === this._cookie || !merged.includes('__Secure-3PSID=')) return;
    const rotated = changedCookieNames(this._cookie, merged);
    this._cookie = merged;
    try {
      if (this._onCredentials) await this._onCredentials({ cookie: merged, rotated });
    } catch (error) {
      this._log('Could not save the rotated cookie', error && error.message);
    }
  }

  // Forces a new sign-in on the next call. Used when the API answers 401 in the
  // middle of a session, which happens when Google revokes the token before its
  // expiry.
  invalidate() {
    this._session = null;
    this._google = null;
  }

  async _post(url, body, { timeoutMs = 30000 } = {}) {
    const session = await this.session();

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${session.jwt}`,
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'X-nl-user-id': session.userId,
        'X-nl-protocol-version': '1',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    return { response, session };
  }

  // Everything anew. Returns the buckets and updates the transport host, which Nest
  // can move us to without notice.
  async appLaunch({ bucketTypes = BUCKET_TYPES, timeoutMs = 30000 } = {}) {
    const session = await this.session();
    const url = `${NEST_HOST}/api/0.1/user/${session.userId}/app_launch`;

    const { response } = await this._post(url, {
      known_bucket_types: bucketTypes,
      known_bucket_versions: [],
    }, { timeoutMs });

    if (response.status === 401) {
      this.invalidate();
      throw new NestAuthError('Nest rejected the request; the session is no longer valid', {
        status: 401, step: 'app_launch', retryable: true,
      });
    }

    if (!response.ok) {
      throw new Error(`Fetching devices from Nest failed (HTTP ${response.status})`);
    }

    // A 200 response that is not JSON, an error page from an intermediate proxy for
    // instance, must become an understandable error and not a raw SyntaxError in the
    // pairing dialog.
    const body = await response.json().catch(() => null);
    if (!body) throw new Error('Nest returned an unreadable response');

    const buckets = body.updated_buckets || [];

    // The transport host comes from here and may differ from the one /session gave.
    const transportUrl = body.service_urls
      && body.service_urls.urls
      && body.service_urls.urls.transport_url;

    if (transportUrl && transportUrl !== this._session.transportUrl) {
      this._log(`Transport moved to ${transportUrl}`);
      this._session = { ...this._session, transportUrl };
    }

    this._log(`app_launch returned ${buckets.length} bucket(s)`);
    return buckets;
  }

  // Waits until something changes. Nest compares the revisions we send in with its
  // own and answers only when they differ, or closes silently on timeout.
  //
  // Returns changed buckets, or an empty list when nothing happened. The caller
  // should call again immediately with updated revisions.
  async subscribe(objects, { timeoutMs = SUBSCRIBE_TIMEOUT_MS, signal = null } = {}) {
    const session = await this.session();

    let response;
    try {
      response = await fetch(`${session.transportUrl}/v6/subscribe`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${session.jwt}`,
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          'X-nl-user-id': session.userId,
          'X-nl-protocol-version': '1',
        },
        body: JSON.stringify({ objects }),
        signal: signal || AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // A timeout here means it was quiet long enough, not that something is wrong. If
      // it is treated as an error, the app stops listening every time the house has been
      // empty for a while, that is, exactly when it should be most reliable.
      if (error.name === 'TimeoutError') return { buckets: [], timedOut: true };
      // An abort we asked for ourselves is no error either: that is how a forced
      // refetch breaks into a connection that would otherwise have stayed open for ten
      // minutes more.
      if (error.name === 'AbortError') return { buckets: [], aborted: true };
      throw error;
    }

    // Nest answers 401 when the JWT expired during the wait. That is normal with long
    // connections, not an error worth notifying the user about.
    if (response.status === 401) {
      this.invalidate();
      return { buckets: [], reauthenticated: true };
    }

    // An empty response means nothing changed within the deadline.
    if (response.status === 304 || response.status === 204) {
      return { buckets: [], reauthenticated: false };
    }

    if (!response.ok) {
      throw new Error(`Listening for changes from Nest failed (HTTP ${response.status})`);
    }

    // A body we cannot read is not "nothing changed". If it were swallowed, the app
    // would report itself healthy and leave old hazard data standing as if it were
    // fresh: an error page from an intermediate proxy would look exactly like a quiet
    // house. Instead we throw, so the loop marks the devices unavailable and backs
    // off.
    //
    // The body itself is never included in the error: it can contain anything, and the
    // error text ends up in the log and in the settings page.
    let body;
    try {
      body = await response.json();
    } catch (error) {
      throw new Error('Nest returned an unreadable response while listening for changes');
    }

    if (!body || typeof body !== 'object') {
      throw new Error('Nest returned an unexpected response while listening for changes');
    }

    return { buckets: Array.isArray(body.objects) ? body.objects : [], reauthenticated: false };
  }
}

// The revision list subscribe wants. Nest wants all three fields; if timestamp is
// left out it answers immediately with everything, and we end up in a tight loop.
function subscribeObjects(buckets) {
  return buckets.map((bucket) => ({
    object_key: bucket.object_key,
    object_revision: bucket.object_revision,
    object_timestamp: bucket.object_timestamp,
  }));
}

// Merges changed buckets into the known ones. Nest only sends what has changed, so
// without this we lose everything we did not get in the last response.
function mergeBuckets(known, changed) {
  const merged = new Map(known.map((bucket) => [bucket.object_key, bucket]));

  for (const bucket of changed) {
    const prev = merged.get(bucket.object_key);
    // The fields are merged, the buckets are not replaced. If Nest sends a partial
    // update with only a few fields, a plain replacement would remove all the rest,
    // and a missing smoke_status reads as unknown, so an ongoing alarm would vanish
    // from Homey.
    merged.set(bucket.object_key, {
      ...prev,
      ...bucket,
      value: { ...(prev && prev.value), ...bucket.value },
    });
  }

  return [...merged.values()];
}

module.exports = {
  NestClient,
  BUCKET_TYPES,
  SUBSCRIBE_TIMEOUT_MS,
  subscribeObjects,
  mergeBuckets,
};
