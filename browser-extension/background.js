'use strict';

// Chrome runs this as a service worker and has to fetch shared.js itself. Firefox
// has no service worker for extensions; there shared.js comes first in the
// manifest's scripts list, and importScripts does not exist.
if (typeof importScripts === 'function') importScripts('shared.js');

// Firefox har promise-baserte API-er under browser, Chrome under chrome.
const api = globalThis.browser || globalThis.chrome;

// Both the address and the cookie are taken from one and the same request: the one
// home.nest.com itself makes to ask Google for a token. That is what the app
// imitates, so those are the values to bring along.
//
// onSendHeaders, not onBeforeSendHeaders: Chrome adds the Cookie header late, and
// only here are the headers final. Listening only: the request is never changed.
function capture(details) {
  if (!self.NestSetup.isIssueTokenUrl(details.url)) return;
  // Session storage: the values disappear when the browser closes and are never
  // written to disk.
  api.storage.session.set({
    issueToken: details.url,
    cookie: self.NestSetup.cookieFromHeaders(details.requestHeaders),
    capturedAt: Date.now(),
  });
}

// home.google.com: any Google Home call carries both the cookie and the API key.
// Stored separately, so a capture from home.nest.com is not overwritten: it has
// the issueToken in addition, and that cookie works for both ways in.
function captureGoogleHome(details) {
  if (!self.NestSetup.isGoogleHomeRpc(details.url)) return;
  const apiKey = self.NestSetup.apiKeyFromHeaders(details.requestHeaders);
  if (!apiKey) return;
  api.storage.session.set({
    apiKey,
    googleCookie: self.NestSetup.cookieFromHeaders(details.requestHeaders),
    googleCapturedAt: Date.now(),
  });
}

// Chrome only includes Cookie when extraHeaders is specified. Firefox does not
// know the value and throws, but sends Cookie anyway, so there the listener is
// registered without it.
function listen(handler, urls) {
  try {
    api.webRequest.onSendHeaders.addListener(handler, { urls }, ['requestHeaders', 'extraHeaders']);
  } catch (error) {
    api.webRequest.onSendHeaders.addListener(handler, { urls }, ['requestHeaders']);
  }
}

listen(capture, ['https://accounts.google.com/o/oauth2/iframerpc*']);
listen(captureGoogleHome, ['https://googlehomefoyer-pa.clients6.google.com/*']);
