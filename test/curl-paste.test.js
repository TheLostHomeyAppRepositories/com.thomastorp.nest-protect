'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { parseCurl, hasControlChars } = require('../lib/curl-paste');
const config = require('../lib/protect-config');

// The form Chrome 152 actually gives: `curl --url '…'`, the cookie in -b. The values are
// made up, but the structure is exactly what the user pasted.
const BASH = "curl --url 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken"
  + "&response_type=token%20id_token&login_hint=AJDLj6example&client_id=733249279899-x.apps.googleusercontent.com"
  + "&origin=https%3A%2F%2Fhome.nest.com&scope=openid&auto=1&fedcm_enabled=true' \\n"
  + "  -H 'accept: */*' \\n"
  + "  -b 'LSOLH=abc; __Secure-3PSID=g.a000example; __Secure-3PAPISID=xy/z; NID=534=abc; __Secure-3PSIDCC=AKEy' \\n"
  + "  -H 'referer: https://accounts.google.com/o/oauth2/iframe'";

// Older Chrome: `curl '…'`, the address right after curl.
const BASH_OLD = "curl 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y' "
  + "-H 'cookie: __Secure-3PSID=g.a000example; NID=1'";

// The cmd variant: double quotes, ^ as line break and escape.
const CMD = 'curl ^"https://accounts.google.com/o/oauth2/iframerpc?action=issueToken^&login_hint=x^&client_id=y^" ^\n'
  + '  -b ^"__Secure-3PSID=g.a000example; NID=1^"';

test('bash: extracts token and cookie', () => {
  const r = parseCurl(BASH);
  assert.ok(r.issueToken.startsWith('https://accounts.google.com/o/oauth2/iframerpc?action=issueToken'));
  assert.ok(r.issueToken.endsWith('fedcm_enabled=true'));
  assert.ok(r.cookie.includes('__Secure-3PSID=g.a000example'));
  // No parts of the cURL may have leaked into the values.
  assert.ok(!r.issueToken.includes("'"));
  assert.ok(!r.cookie.includes('-H'));
});

test('older bash without --url, cookie in a header', () => {
  const r = parseCurl(BASH_OLD);
  assert.equal(r.issueToken, 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y');
  assert.ok(r.cookie.startsWith('__Secure-3PSID=g.a000example'));
});

test('the cmd variant with ^ escapes', () => {
  const r = parseCurl(CMD);
  assert.equal(r.issueToken, 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=x&client_id=y');
  assert.ok(r.cookie.includes('__Secure-3PSID=g.a000example'));
  assert.ok(!r.cookie.includes('^'));
});

test('plain text gives empty values, not an error', () => {
  const r = parseCurl('just some junk without a url');
  assert.equal(r.issueToken, '');
  assert.equal(r.cookie, '');
  assert.deepEqual(parseCurl(undefined), { issueToken: '', cookie: '', apiKey: '' });
});

test('control characters are detected character by character', () => {
  assert.equal(hasControlChars('a\nb'), true);
  assert.equal(hasControlChars('clean=value; other=2'), false);
});

// The crucial part: what the parser produces must be accepted by the app's own validation.
test("the result passes the app's validation", () => {
  const r = parseCurl(BASH);
  assert.deepEqual(config.validate(r), []);
});

// Firefox puts the cookie in a header and writes cURL with ^ escaping in cmd.
// The settings page and the repair view have their own copies of the parser; they
// used to be tested only against Chrome's -b format and found no cookie here.
test('Firefox "Copy as cURL" for Windows gives both values', () => {
  const url = 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken&login_hint=AAA&client_id=BBB&auto=1';
  const cookie = 'NID=n1; __Secure-3PSID=g.a000y; LSID=s.NO|s.youtube:g.a000z';
  const esc = (s) => s.replace(/[%&|"]/g, (c) => `^${c}`);
  const text = `curl.exe ^"${esc(url)}^" ^\n  --compressed ^\n`
    + `  -H ^"User-Agent: Mozilla/5.0 Firefox/156.0^" ^\n  -H ^"Cookie: ${esc(cookie)}^" ^\n  -H ^"TE: trailers^"`;
  const parsed = parseCurl(text);
  assert.equal(parsed.issueToken, url);
  assert.equal(parsed.cookie, cookie);
});

// From home.google.com: the GetHomeGraph call, copied as cURL (Windows) from
// Firefox. The shape is like a real capture 13.12.2026, with made-up values.
const API_KEY = `AIza${'k'.repeat(35)}`;
const GOOGLE_COOKIE = 'SID=g.a000s; __Secure-3PSID=g.a000p3; SAPISID=sap/x; __Secure-1PAPISID=sap/x; __Secure-3PAPISID=sap/x';
const GOOGLE_CURL = 'curl.exe ^"https://googlehomefoyer-pa.clients6.google.com/^$rpc/google.internal.home.foyer.v1.StructuresService/GetHomeGraph^" ^\n'
  + '  --compressed ^\n  -X POST ^\n'
  + '  -H ^"X-Server-Token: CAMSEhUJ^" ^\n'
  + `  -H ^"X-Goog-Api-Key: ${API_KEY}^" ^\n`
  + '  -H ^"Authorization: SAPISIDHASH 1797178964_abc SAPISID1PHASH 1797178964_abc^" ^\n'
  + `  -H ^"Cookie: ${GOOGLE_COOKIE}^" ^\n`
  + '  --data-raw ^"^[null,null^]^"';

test('home.google.com: cookie and API key, no issueToken', () => {
  const parsed = parseCurl(GOOGLE_CURL);
  assert.equal(parsed.issueToken, '');
  assert.equal(parsed.cookie, GOOGLE_COOKIE);
  assert.equal(parsed.apiKey, API_KEY);
  assert.deepEqual(config.validate(parsed), [], 'enough for pure Google Home mode');
});

test('a truncated API key is not included', () => {
  assert.equal(parseCurl(GOOGLE_CURL.replace(API_KEY, API_KEY.slice(0, 20))).apiKey, '');
});

// The settings page and the repair view cannot import modules and have
// their own copies of the parser. The copies are extracted from the HTML and run against the same
// pasted inputs, so they do not drift from the reference.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function pageParser(file) {
  const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const start = html.indexOf('function stripCaret(');
  const end = html.indexOf('return { issueToken: token', start);
  const close = html.indexOf('}', end);
  assert.ok(start > 0 && end > start, `did not find the parser in ${file}`);
  const source = `${html.slice(start, close + 1)}\n}`;
  const context = {};
  vm.runInNewContext(`${source}\nthis.parseCurl = parseCurl;`, context);
  return context.parseCurl;
}

for (const file of ['settings/index.html', 'drivers/protect/repair/reconnect.html']) {
  test(`the copy in ${file} gives the same as the reference`, () => {
    const parse = pageParser(file);
    const firefoxNest = 'curl.exe ^"https://accounts.google.com/o/oauth2/iframerpc?action=issueToken^&login_hint=A^&client_id=B^" ^\n'
      + '  -H ^"Cookie: NID=n1; __Secure-3PSID=g.a000y^"';
    for (const input of [BASH, GOOGLE_CURL, firefoxNest, 'just text']) {
      assert.deepEqual({ ...parse(input) }, parseCurl(input));
    }
  });
}

