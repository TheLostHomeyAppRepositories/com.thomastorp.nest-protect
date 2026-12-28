'use strict';

// Pulls the issue token and cookie out of a "Copy as cURL" from Chrome, so the
// user can paste one thing instead of picking two values out of DevTools by hand.
// Pure text processing: no network, no Chrome API, so the whole parsing can be
// tested against real pastes.
//
// Chrome offers two variants. bash uses single quotes and `\` for line breaks; cmd
// (Windows) uses double quotes and `^` both for line breaks and as an escape in
// front of special characters. Both must be understood.

// Control characters are checked character by character, not with a regex built
// from \u codes. Written as a literal, the code could easily get a real control
// character in it through an unlucky paste, and then the whole file stops loading.
function hasControlChars(value) {
  const text = String(value || '');
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

// Removes what separates the two cURL variants, so the rest of the parsing can
// treat them alike: line continuations (`\` in bash, `^` in cmd) become spaces,
// and a `^` in front of a character in the cmd variant is dropped.
function normalise(input) {
  let text = String(input || '');
  text = text.split('^\r\n').join(' ').split('^\n').join(' ');
  text = text.split('\\r\n').join(' ').split('\\n').join(' ');

  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '^' && i + 1 < text.length) {
      out += text[i + 1];
      i += 1;
    } else {
      out += text[i];
    }
  }
  return out;
}

// The address is taken from anywhere in the text, not from a fixed place after
// `curl`. Chrome 152 writes `curl --url '…'`, older versions `curl '…'`, and a
// future version may come up with something else. All of them have the iframerpc
// URL itself somewhere, and that is the one we want.
const ISSUE_TOKEN_MARK = 'https://accounts.google.com/o/oauth2/iframerpc?';

function findIssueToken(text) {
  const start = text.indexOf(ISSUE_TOKEN_MARK);
  if (start < 0) return '';
  let end = start;
  while (end < text.length) {
    const ch = text[end];
    if (ch === "'" || ch === '"' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') break;
    end += 1;
  }
  return text.slice(start, end);
}

function quotedAfter(text, from) {
  let i = from;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  const quote = text[i];
  if (quote !== "'" && quote !== '"') return '';
  const close = text.indexOf(quote, i + 1);
  return close < 0 ? '' : text.slice(i + 1, close);
}

// The cookie is either in a `-b`/`--cookie` argument or in a `-H 'cookie: …'`
// header. Chrome uses the former, but both are seen in practice, so we take
// whichever we find first.
function findCookie(text) {
  const marks = [' -b ', ' --cookie ', '\n-b ', '\n--cookie '];
  for (const mark of marks) {
    const at = text.indexOf(mark);
    if (at >= 0) {
      const value = quotedAfter(text, at + mark.length);
      if (value) return value.trim();
    }
  }

  const lower = text.toLowerCase();
  let at = lower.indexOf('cookie:');
  while (at >= 0) {
    const quote = text[at - 1];
    if (quote === "'" || quote === '"') {
      const close = text.indexOf(quote, at);
      if (close > at) return text.slice(at + 'cookie:'.length, close).trim();
    }
    at = lower.indexOf('cookie:', at + 7);
  }
  return '';
}

// From home.google.com: the Google Home calls carry the website's API key in a
// header of its own. Only a value with the right shape is taken, so a truncated
// paste does not yield half a key.
const API_KEY_HEADER = 'x-goog-api-key:';

function findApiKey(text) {
  const at = text.toLowerCase().indexOf(API_KEY_HEADER);
  if (at < 0) return '';
  const found = text.slice(at + API_KEY_HEADER.length).trim().match(/^AIza[0-9A-Za-z_-]{35}/);
  return found ? found[0] : '';
}

// One call for the settings page and the repair view. A leading space makes the
// ` -b ` pattern match even when the cURL starts with that argument.
function parseCurl(input) {
  const text = ` ${normalise(input)}`;
  return {
    issueToken: findIssueToken(text),
    cookie: findCookie(text),
    apiKey: findApiKey(text),
  };
}

module.exports = { parseCurl, normalise, hasControlChars };
