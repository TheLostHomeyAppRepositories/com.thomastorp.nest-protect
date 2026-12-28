'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { NestClient } = require('../lib/nest-client');

// A response with status 200 and a body we cannot read must not become
// "nothing changed". If it does, the app reports itself healthy while showing
// old hazard data: an error page from a proxy would look like a quiet house.

const COOKIE = '__Secure-3PSID=secret-value-that-must-not-leak; NID=511=abc';

function clientWithSession() {
  const client = new NestClient({ issueToken: 'https://example.invalid', cookie: COOKIE });
  // Skips the sign-in: we are testing the response handling, not auth.
  client._session = {
    jwt: 'jwt-that-must-not-leak',
    userId: '1',
    transportUrl: 'https://transport.invalid',
    expiresAt: Date.now() + 3600 * 1000,
  };
  return client;
}

function stubFetch(response) {
  const original = global.fetch;
  global.fetch = async () => response;
  return () => { global.fetch = original; };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => {
      if (typeof body === 'function') return body();
      return body;
    },
  };
}

test('invalid JSON with status 200 becomes an error, not "no changes"', async () => {
  const restore = stubFetch(jsonResponse(() => {
    throw new SyntaxError('Unexpected token < in JSON at position 0');
  }));

  try {
    await assert.rejects(
      () => clientWithSession().subscribe([]),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /unreadable/i);
        return true;
      },
    );
  } finally {
    restore();
  }
});

test('an HTML error page becomes an error, and the body does not leak into the message', async () => {
  const html = '<html><body>502 Bad Gateway — upstream said __Secure-3PSID=leaked</body></html>';
  const restore = stubFetch(jsonResponse(() => { throw new SyntaxError(`Unexpected token < ... ${html}`); }));

  try {
    await clientWithSession().subscribe([]);
    assert.fail('should have thrown');
  } catch (error) {
    assert.ok(!error.message.includes('__Secure-3PSID'), 'no cookie in the error message');
    assert.ok(!error.message.includes('502 Bad Gateway'), 'no response body in the error message');
    assert.ok(!error.message.includes('jwt-that-must-not-leak'), 'no JWT in the error message');
  } finally {
    restore();
  }
});

test('a response that is not an object becomes an error', async () => {
  for (const body of [null, 'ok', 42]) {
    const restore = stubFetch(jsonResponse(body));
    try {
      await assert.rejects(() => clientWithSession().subscribe([]), /unexpected response/i);
    } finally {
      restore();
    }
  }
});

test('a valid response without changes gives an empty list and no error', async () => {
  const restore = stubFetch(jsonResponse({ objects: [] }));
  try {
    const result = await clientWithSession().subscribe([]);
    assert.deepStrictEqual(result.buckets, []);
    assert.strictEqual(result.reauthenticated, false);
  } finally {
    restore();
  }
});

test('a valid response with changes delivers the buckets', async () => {
  const bucket = { object_key: 'topaz.A', object_revision: 2, object_timestamp: 3, value: {} };
  const restore = stubFetch(jsonResponse({ objects: [bucket] }));
  try {
    const result = await clientWithSession().subscribe([]);
    assert.strictEqual(result.buckets.length, 1);
    assert.strictEqual(result.buckets[0].object_key, 'topaz.A');
  } finally {
    restore();
  }
});

test('objects that is not a list is treated as no changes', async () => {
  const restore = stubFetch(jsonResponse({ objects: 'nope' }));
  try {
    const result = await clientWithSession().subscribe([]);
    assert.deepStrictEqual(result.buckets, []);
  } finally {
    restore();
  }
});

test('401 while listening asks for a new sign-in instead of failing', async () => {
  const restore = stubFetch(jsonResponse({}, { ok: false, status: 401 }));
  try {
    const result = await clientWithSession().subscribe([]);
    assert.strictEqual(result.reauthenticated, true);
    assert.deepStrictEqual(result.buckets, []);
  } finally {
    restore();
  }
});

test('an HTTP error mentions the status but no credentials', async () => {
  const restore = stubFetch(jsonResponse({}, { ok: false, status: 502 }));
  try {
    await clientWithSession().subscribe([]);
    assert.fail('should have thrown');
  } catch (error) {
    assert.match(error.message, /502/);
    assert.ok(!error.message.includes('__Secure-3PSID'));
    assert.ok(!error.message.includes('jwt-that-must-not-leak'));
  } finally {
    restore();
  }
});
