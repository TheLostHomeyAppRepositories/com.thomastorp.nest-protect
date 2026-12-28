'use strict';

// Google Home's own backend, "Foyer" (googlehomefoyer-pa.googleapis.com). It is
// what home.google.com and the Google Home app use, and the way forward when
// Google shuts down home.nest.com on 25.01.2027. Verified 12.12.2026: the same
// Google access token the app already fetches via issueToken gets in, without any
// extra scope, and all the alarms come through with smoke, CO and battery.
//
// Foyer has no long-poll like home.nest.com. The app polls at a fixed interval
// instead; Google's push channel is a possible improvement later.
//
// Two ways in, tried in this order:
//   token   plain gRPC over HTTP/2 against googleapis.com, with the Google token
//           from issueToken. Binary protobuf.
//   cookie  the way home.google.com does it, against clients6.google.com with
//           cookie, SAPISIDHASH and API key (see google-web.js). That address only
//           accepts JSPB (application/json+protobuf), and googleapis.com does not
//           accept cookies, so this route has its own format.
// If the token route answers with a rejected sign-in, the client moves to the
// cookie route and stays there. That is what happens if the issueToken address
// dies on 25.01.2027.
//
// The message numbers are taken from foyer.proto in homebridge-nest-accfactory
// (Apache-2.0), which was first. JSPB uses the same numbers.

const http2 = require('http2');
const crypto = require('crypto');
const wire = require('./protowire');
const { WEB_ORIGIN, webAuthorization, webCookieHeader } = require('./google-web');

const FOYER_HOST = 'https://googlehomefoyer-pa.googleapis.com';
const FOYER_WEB_HOST = 'https://googlehomefoyer-pa.clients6.google.com';
const PREFIX = 'google.internal.home.foyer.v1.';
const TIMEOUT_MS = 20000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/27.2 Safari/605.1.15';

// Foyer hides Nest devices unless you ask for them explicitly.
const DEVICE_TYPE_TOPAZ = 1;
const DEVICE_TYPE_KRYPTONITE = 2;

// gRPC status codes we handle separately.
const GRPC_OK = 0;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_UNAUTHENTICATED = 16;

// Which client we present ourselves as. Foyer decides which traits it shows based
// on the client version; this is the Google Home app's, which Homebridge uses.
// The fields: platform = 1 (Android), androidClientInfo.appReleaseVersion.
function clientEnvironment() {
  const android = wire.encodeString(2, '4.41.28.1');
  return Buffer.concat([wire.encodeVarint(1, 1), wire.encodeBytes(2, android)]).toString('base64');
}

class FoyerError extends Error {
  constructor(message, { status = null, auth = false, apiKey = false } = {}) {
    super(message);
    this.name = 'FoyerError';
    this.status = status;
    // Rejected sign-in. The caller should fetch a new token, not just retry.
    this.auth = auth;
    // Google did not accept the API key. A new sign-in does not fix that, only a new
    // key.
    this.apiKey = apiKey;
  }
}

// ---- requests ----

function homeGraphRequest(requestId = crypto.randomUUID()) {
  // The field is a repeated enum, sent packed the way proto3 does it.
  const types = Buffer.from([DEVICE_TYPE_TOPAZ, DEVICE_TYPE_KRYPTONITE]);
  return Buffer.concat([wire.encodeString(3, requestId), wire.encodeBytes(10, types)]);
}

function traitsRequest(uuids) {
  return Buffer.concat(uuids.map((uuid) => wire.encodeMessage(1, [wire.encodeString(1, uuid)])));
}

// The same requests in JSPB. Field 10 is the types to show. Field 3 (request id)
// gives 503 on clients6, so it is not sent here.
function homeGraphJspb() {
  const request = new Array(10).fill(null);
  request[9] = [DEVICE_TYPE_TOPAZ, DEVICE_TYPE_KRYPTONITE];
  return JSON.stringify(request);
}

// One repeated field with DeviceId messages: [[[uuid], [uuid]]]. Without the
// outermost level Google answers 400.
function traitsJspb(uuids) {
  return JSON.stringify([uuids.map((uuid) => [uuid])]);
}

// ---- transport ----

function frame(payload) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

// One connection per call. The calls are few (once a quarter of an hour or less
// per type), and an open HTTP/2 session that Google closes silently is a source
// of hanging calls we do not need.
function call(service, method, payload, accessToken, { timeoutMs = TIMEOUT_MS, host = FOYER_HOST } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let session = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (session) session.close();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => {
      if (session) session.destroy();
      finish(new FoyerError(`Foyer ${method} timed out`));
    }, timeoutMs);

    try {
      session = http2.connect(host);
    } catch (error) {
      finish(new FoyerError(`Could not reach Google Home (${error.code || error.message})`));
      return;
    }
    session.on('error', (error) => finish(new FoyerError(`Could not reach Google Home (${error.code || error.message})`)));

    const request = session.request({
      ':method': 'POST',
      ':path': `/${PREFIX}${service}/${method}`,
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/grpc',
      'user-agent': USER_AGENT,
      te: 'trailers',
      'request-id': crypto.randomUUID(),
      referer: 'https://home.google.com',
      origin: 'https://home.google.com',
      'foyer-gha-environment': clientEnvironment(),
      'grpc-timeout': `${Math.ceil(timeoutMs / 1000)}S`,
    });

    const chunks = [];
    let status = null;
    let grpcMessage = null;
    let httpStatus = null;
    const readStatus = (headers) => {
      if (headers['grpc-status'] !== undefined) status = Number(headers['grpc-status']);
      if (headers['grpc-message']) {
        try { grpcMessage = decodeURIComponent(headers['grpc-message']); } catch { grpcMessage = headers['grpc-message']; }
      }
    };
    request.on('response', (headers) => { httpStatus = headers[':status']; readStatus(headers); });
    request.on('trailers', readStatus);
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('error', (error) => finish(new FoyerError(`Foyer ${method} failed (${error.code || error.message})`)));
    request.on('end', () => {
      if (status === GRPC_UNAUTHENTICATED || status === GRPC_PERMISSION_DENIED || httpStatus === 401) {
        finish(new FoyerError(`Google Home rejected the sign-in (${grpcMessage || `status ${status}`})`, { status, auth: true }));
        return;
      }
      if (status !== GRPC_OK) {
        finish(new FoyerError(`Foyer ${method} failed (${grpcMessage || `status ${status}, HTTP ${httpStatus}`})`, { status }));
        return;
      }
      const data = Buffer.concat(chunks);
      if (data.length < 5) {
        finish(null, Buffer.alloc(0));
        return;
      }
      const length = data.readUInt32BE(1);
      finish(null, data.subarray(5, 5 + length));
    });
    request.end(frame(payload));
  });
}

// Why a call failed, without the error text itself. undici quotes an invalid
// header value verbatim, and here the headers are cookie and signature.
function networkReason(error) {
  if (!error) return 'unknown';
  const cause = error.cause && (error.cause.code || error.cause.name);
  return String(error.code || cause || error.name || 'network error');
}

// Google's own error text from a JSPB error response ([code, message, …]). Only
// the message: it explains the error and carries no values we sent.
//
// Google often appends "See https://developers.google.com/…". The first version
// cut the text at a fixed number of characters, in the middle of that address, and
// a user saw "developers.goo" in the repair dialog and wondered whether it was
// fake. The reference is therefore removed entirely, and the rest is shortened at
// a word boundary.
const MAX_ERROR_CHARS = 160;

function webErrorMessage(text) {
  let message = null;
  try {
    const body = JSON.parse(text);
    if (Array.isArray(body) && typeof body[1] === 'string') message = body[1];
  } catch {
    // Not JSON; then all we have is the status code.
  }
  if (!message) return null;
  message = message.replace(/\s*See https?:\/\/\S*/gi, '').replace(/\s+/g, ' ').trim();
  if (message.length > MAX_ERROR_CHARS) {
    const cut = message.slice(0, MAX_ERROR_CHARS);
    message = `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 40))}…`;
  }
  return message || null;
}

// One call the way home.google.com does it. Returns the response fields and the
// cookies Google set, so the caller can keep the rotation.
async function webCall(service, method, body, {
  cookie, apiKey, timeoutMs = TIMEOUT_MS, host = FOYER_WEB_HOST,
}) {
  let response;
  try {
    response = await fetch(`${host}/$rpc/${PREFIX}${service}/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json+protobuf',
        'x-goog-api-key': apiKey,
        'x-goog-authuser': '0',
        'x-user-agent': 'grpc-web-javascript/0.1',
        authorization: webAuthorization(cookie),
        cookie: webCookieHeader(cookie),
        origin: WEB_ORIGIN,
        referer: `${WEB_ORIGIN}/`,
        'user-agent': USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error && error.name === 'TimeoutError') throw new FoyerError(`Foyer ${method} timed out`);
    throw new FoyerError(`Could not reach Google Home (${networkReason(error)})`);
  }

  const text = await response.text();
  if (!response.ok) {
    const detail = webErrorMessage(text);
    const reason = detail || `HTTP ${response.status}`;
    // 403 "unregistered callers" means a missing or unknown API key, not a signed-out
    // user. Those are two different things for the user to do.
    if (response.status === 403 && /unregistered callers|API key|API_KEY/i.test(detail || '')) {
      throw new FoyerError(`Google Home did not accept the API key (${reason})`, { status: 403, apiKey: true });
    }
    if (response.status === 401 || response.status === 403) {
      throw new FoyerError(`Google Home rejected the sign-in (${reason})`, { status: response.status, auth: true });
    }
    throw new FoyerError(`Foyer ${method} failed (${reason})`, { status: response.status });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FoyerError(`Foyer ${method} returned an unreadable response`);
  }

  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  return { fields: wire.fromJspb(parsed), setCookies };
}

// ---- decoding: google.protobuf.Struct / Value ----

function structValue(fields) {
  if (!fields) return null;
  if (fields.has(1)) return null;
  if (fields.has(2)) return wire.double(fields, 2);
  if (fields.has(3)) return wire.text(fields, 3);
  if (fields.has(4)) return wire.bool(fields, 4);
  if (fields.has(5)) return struct(wire.message(fields, 5));
  if (fields.has(6)) return wire.messages(wire.message(fields, 6), 1).map(structValue);
  return null;
}

function struct(fields) {
  const result = {};
  if (!fields) return result;
  for (const entry of wire.messages(fields, 1)) {
    const name = wire.text(entry, 1);
    if (name) result[name] = structValue(wire.message(entry, 2));
  }
  return result;
}

// ---- decoding: the device list ----

function device(fields, room) {
  const id = wire.message(fields, 1) || new Map();
  const thirdParty = wire.message(id, 2) || new Map();
  const hardware = wire.message(fields, 17) || new Map();
  const otherIds = wire.message(fields, 39);
  const others = otherIds ? wire.messages(otherIds, 1).map((entry) => ({
    type: wire.text(entry, 1), id: wire.text(entry, 2),
  })) : [];

  return {
    uuid: wire.text(id, 1),
    idType: wire.text(thirdParty, 1),
    type: wire.text(fields, 6),
    name: wire.text(fields, 4),
    room,
    model: wire.text(hardware, 2),
    softwareVersion: wire.text(hardware, 4),
    attributes: struct(wire.message(fields, 20)),
    otherIds: others,
  };
}

// Takes either the binary response or already read fields (JSPB).
const fieldsOf = (input) => (Buffer.isBuffer(input) ? wire.decode(input) : input);

function parseHomeGraph(input) {
  const response = fieldsOf(input);
  const devices = [];
  for (const home of wire.messages(response, 2)) {
    for (const entry of wire.messages(home, 7)) devices.push(device(entry, null));
    for (const room of wire.messages(home, 6)) {
      const roomName = wire.text(room, 3);
      for (const entry of wire.messages(room, 5)) devices.push(device(entry, roomName));
    }
  }
  for (const entry of wire.messages(response, 3)) devices.push(device(entry, null));

  // The same device appears both in the home's list, with all details, and in the
  // room, as just a reference with an id. We merge them field by field and never let
  // an empty field overwrite a known one, otherwise the room reference would have
  // wiped out name and type.
  const byUuid = new Map();
  for (const entry of devices) {
    if (!entry.uuid) continue;
    const known = byUuid.get(entry.uuid) || {};
    const merged = { ...known };
    for (const [name, value] of Object.entries(entry)) {
      const empty = value === null || value === undefined
        || (Array.isArray(value) && value.length === 0)
        || (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0);
      if (!empty || !(name in merged)) merged[name] = value;
    }
    byUuid.set(entry.uuid, merged);
  }
  return [...byUuid.values()];
}

// ---- decoding: state ----

function scalar(fields) {
  if (!fields) return null;
  if (fields.has(1)) return null;
  if (fields.has(2)) return wire.double(fields, 2);
  if (fields.has(3)) return wire.text(fields, 3);
  if (fields.has(4)) return wire.bool(fields, 4);
  if (fields.has(5)) return properties(wire.message(fields, 5));
  if (fields.has(6)) return wire.messages(wire.message(fields, 6), 1).map(scalar);
  return null;
}

function properties(fields) {
  const result = {};
  if (!fields) return result;
  for (const property of wire.messages(fields, 1)) {
    const name = wire.text(property, 1);
    if (name) result[name] = scalar(wire.message(property, 2));
  }
  return result;
}

// Map from the device uuid to { category: { trait: value } }.
function parseTraits(input) {
  const response = fieldsOf(input);
  const result = new Map();
  for (const state of wire.messages(response, 1)) {
    const wrapper = wire.message(state, 1);
    const uuid = wrapper ? wire.text(wrapper, 1) : null;
    if (!uuid) continue;
    const categories = {};
    for (const category of wire.messages(state, 2)) {
      const name = wire.text(category, 1);
      if (!name) continue;
      const traits = {};
      for (const property of wire.messages(category, 2)) {
        const traitName = wire.text(property, 1);
        if (traitName) traits[traitName] = scalar(wire.message(property, 2));
      }
      categories[name] = traits;
    }
    result.set(uuid, categories);
  }
  return result;
}

// Rejections that mean this way in is closed, but not necessarily the next one. A
// network outage is not one of them: then we do not reach Google the other way
// either.
function closesRoute(error) {
  if (!error) return false;
  if (error.name === 'FoyerError') return error.auth === true;
  // From the issueToken call: Google answered, but gave no token. Also 400 and 404,
  // which is what we expect the day the address is removed.
  if (error.name === 'NestAuthError') return error.retryable === false || Boolean(error.status);
  return false;
}

class FoyerClient {
  // getAccessToken: async () => Google access token (the token route), or null.
  // web: { apiKey, getCookie: () => cookie, onSetCookies: async (list) } for the
  //      cookie route, or null.
  constructor({
    getAccessToken = null, web = null, host = FOYER_HOST, webHost = FOYER_WEB_HOST, log = () => {},
  }) {
    this._getAccessToken = getAccessToken;
    this._web = web;
    this._host = host;
    this._webHost = webHost;
    this._log = log;
    this._routes = [];
    if (getAccessToken) this._routes.push('token');
    if (web) this._routes.push('cookie');
    this._route = 0;
  }

  // The route in use now: 'token', 'cookie' or null.
  get via() {
    return this._routes[this._route] || null;
  }

  async _token(service, method, payload) {
    const token = await this._getAccessToken();
    return wire.decode(await call(service, method, payload, token, { host: this._host }));
  }

  async _cookie(service, method, body) {
    const { fields, setCookies } = await webCall(service, method, body, {
      cookie: this._web.getCookie(), apiKey: this._web.apiKey, host: this._webHost,
    });
    if (setCookies.length > 0 && this._web.onSetCookies) {
      try {
        await this._web.onSetCookies(setCookies);
      } catch (error) {
        // A failed save must not bring down a successful call.
        this._log('Could not save cookies from Google Home', error && error.message);
      }
    }
    return fields;
  }

  async _request(service, method, binary, jspb) {
    for (;;) {
      const via = this.via;
      if (!via) throw new FoyerError('No way to sign in to Google Home is set up', { auth: true });
      try {
        return via === 'token'
          ? await this._token(service, method, binary())
          : await this._cookie(service, method, jspb());
      } catch (error) {
        if (!closesRoute(error) || this._route >= this._routes.length - 1) throw error;
        this._route += 1;
        this._log(`Google Home via ${via} was refused (${error.message}); switching to ${this.via}`);
      }
    }
  }

  async devices() {
    return parseHomeGraph(await this._request(
      'StructuresService', 'GetHomeGraph', () => homeGraphRequest(), () => homeGraphJspb(),
    ));
  }

  async traits(uuids) {
    if (uuids.length === 0) return new Map();
    return parseTraits(await this._request(
      'HomeControlService', 'GetTraits', () => traitsRequest(uuids), () => traitsJspb(uuids),
    ));
  }
}

module.exports = {
  FoyerClient,
  FoyerError,
  FOYER_HOST,
  FOYER_WEB_HOST,
  webErrorMessage,
  homeGraphRequest,
  traitsRequest,
  homeGraphJspb,
  traitsJspb,
  webCall,
  parseHomeGraph,
  parseTraits,
  call,
};
