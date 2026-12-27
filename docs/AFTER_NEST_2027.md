# After home.nest.com closes (25 January 2027)

[← Back to the README](../README.md)

Google retires the Nest app and home.nest.com on 25 January 2027. The app keeps
using home.nest.com while it answers, because its long-poll delivers alarms the
second they happen. If it stops answering, the app switches by itself to Google
Home's own backend (Foyer) and keeps the same devices, flows and history. It
retries home.nest.com every hour.

Two ways into Google Home, tried in this order:

1. **Issue token.** The Google access token the app already fetches is accepted
   by Foyer as it is.
2. **Cookie.** If Google stops issuing that token, the app signs in the way
   home.google.com does: the same Google cookie, a `SAPISIDHASH` signature made
   from it, and home.google.com's public API key, which is built in. The cookie
   users already have from the home.nest.com capture works for this, so nobody
   has to set anything up again.

Through Google Home the app gets smoke, CO, battery and whether the alarm is
online. Heat, removed from base, the manual test and Home/Away are only
available through home.nest.com, and alarms arrive within about 15 seconds
(polling) instead of instantly.

New setups after 25 January need no issue token: the cookie from home.google.com
is enough. Paste a cURL of one of the page's Google Home requests (for example
`GetHomeGraph`) into the settings, and the cookie is filled in. The API key field
is only an override for the day Google changes the built-in key.
