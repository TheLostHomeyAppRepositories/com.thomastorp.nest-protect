'use strict';

(() => {
  const { hasSessionCookie, hasWebCookies, cookieNames } = self.NestSetup;
  const $ = (id) => document.getElementById(id);
  const api = globalThis.browser || globalThis.chrome;
  const isFirefox = navigator.userAgent.includes('Firefox/');
  const HOSTS = {
    origins: [
      'https://accounts.google.com/*',
      'https://home.nest.com/*',
      'https://home.google.com/*',
      'https://googlehomefoyer-pa.clients6.google.com/*',
    ],
  };
  const KEYS = ['issueToken', 'cookie', 'capturedAt', 'apiKey', 'googleCookie', 'googleCapturedAt'];

  // Firefox lets the user withdraw site access after installation. Without it the
  // extension never sees the request, and the popup would sit waiting forever
  // without saying why.
  async function hasHostAccess() {
    try {
      return await api.permissions.contains(HOSTS);
    } catch (error) {
      return true;
    }
  }

  // A request without a session cookie usually means the page reused its own session
  // instead of asking Google. Clearing site data forces a new sign-in. The advice
  // used to be to turn off tracking protection, but one user got a sign-in loop from
  // that, and both our own captures worked with it on.
  const FIREFOX_ETP_HINT = ' In Firefox, click the shield in the address bar on home.nest.com, '
    + 'choose Clear cookies and site data, reload and sign in again. Keep Enhanced Tracking Protection on.';

  // Google rotates parts of the cookie within minutes. A capture that has been
  // sitting for a while may already be stale, so the age is shown and the user is
  // asked to reload the page when it gets old.
  const STALE_MS = 5 * 60 * 1000;

  function problem(text) {
    $('problem').textContent = text;
    $('problem').hidden = !text;
  }

  function show(ready) {
    $('waiting').hidden = ready;
    $('ready').hidden = !ready;
  }

  async function captured() {
    return api.storage.session.get(KEYS);
  }

  // Two captures can exist side by side. From home.nest.com come the issueToken and
  // a cookie that works for both ways in; from home.google.com come the API key and
  // a cookie that only works together with it. If both exist, the cookie from
  // home.nest.com is used, so the app can use both routes.
  function choose(values) {
    const nest = Boolean(values.issueToken) && hasSessionCookie(values.cookie);
    const google = Boolean(values.apiKey) && hasWebCookies(values.googleCookie);
    return {
      nest,
      google,
      issueToken: nest ? values.issueToken : '',
      cookie: nest ? values.cookie : (google ? values.googleCookie : ''),
      apiKey: values.apiKey || '',
      capturedAt: nest ? values.capturedAt : values.googleCapturedAt,
    };
  }

  // The Copy buttons used to do nothing when the value was missing or the clipboard
  // refused: the error ended up in an unhandled promise and the user saw nothing.
  // Now the button always says what happened.
  async function copy(text, what, missing) {
    if (!text) {
      $('status').textContent = missing;
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      $('status').textContent = `${what} copied.`;
    } catch (error) {
      $('status').textContent = `Could not copy the ${what.toLowerCase()}: ${error.message}`;
    }
  }

  async function render() {
    const values = await captured();
    const { issueToken, cookie } = values;
    const chosen = choose(values);
    problem('');

    const access = await hasHostAccess();
    $('grant').hidden = access;
    if (!access) {
      show(false);
      problem('The extension is not allowed to see google.com, home.nest.com and home.google.com yet.');
      return;
    }

    if (!issueToken && !chosen.google) {
      show(false);
      return;
    }

    // The token was captured, so the page has loaded. If the session cookie is still
    // missing, it is not a sign-out the extension can see, so the names are listed,
    // never the values, so the error explains itself. If we have a usable capture from
    // home.google.com, that is enough, and then there is no reason to stop here.
    if (!chosen.nest && !chosen.google) {
      show(false);
      const names = cookieNames(cookie);
      const hint = isFirefox ? FIREFOX_ETP_HINT : '';
      problem(names.length
        ? `The request had no Google session cookie. Cookies sent: ${names.join(', ')}.${hint}`
        : `The request carried no cookies at all. Sign in to Google on home.nest.com and reload the page.${hint}`);
      return;
    }

    show(true);
    $('tokenRow').hidden = !chosen.nest;
    $('keyRow').hidden = !chosen.apiKey;
    $('keyNote').hidden = !chosen.apiKey;
    const { capturedAt } = chosen;
    const minutes = Math.round((Date.now() - (capturedAt || 0)) / 60000);
    $('age').textContent = Date.now() - capturedAt > STALE_MS
      ? `Captured ${minutes} min ago. Reload the page for fresh values.`
      : `Captured ${minutes < 1 ? 'just now' : `${minutes} min ago`}.`;
  }

  $('open').addEventListener('click', () => api.tabs.create({ url: 'https://home.nest.com/' }));
  const openGoogle = () => api.tabs.create({ url: 'https://home.google.com/' });
  $('openGoogle').addEventListener('click', openGoogle);

  // Must be called directly from the click; Firefox only accepts permission requests
  // that follow from a user action.
  $('grant').addEventListener('click', async () => {
    await api.permissions.request(HOSTS);
    render();
  });

  $('copyToken').addEventListener('click', async () => {
    const { issueToken } = choose(await captured());
    await copy(issueToken, 'Issue token',
      'No issue token yet. Only home.nest.com makes one; from home.google.com the cookie is enough.');
  });

  $('copyCookie').addEventListener('click', async () => {
    const { cookie } = choose(await captured());
    await copy(cookie, 'Cookie', 'No usable cookie yet. Reload the page and open this window again.');
  });

  $('copyKey').addEventListener('click', async () => {
    const { apiKey } = choose(await captured());
    await copy(apiKey, 'Google Home API key', 'No API key yet. Open home.google.com and wait for your home.');
  });

  $('clear').addEventListener('click', async () => {
    await api.storage.session.remove(KEYS);
    await navigator.clipboard.writeText('');
    $('status').textContent = '';
    render();
  });

  // Detects a new capture when the Nest page is reloaded while the window is open.
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && (changes.issueToken || changes.cookie || changes.apiKey || changes.googleCookie)) render();
  });

  render().catch((error) => problem(`Something went wrong: ${error.message}`));
})();
