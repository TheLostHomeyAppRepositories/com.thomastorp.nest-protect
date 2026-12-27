# Nest Protect for Homey

<p align="center">
  <img src="docs/images/overview.png" alt="Nest Protect for Homey: alarms reach Homey through a connection the Nest cloud holds open" width="100%">
</p>

<p>
  <a href="https://homey.app/a/com.thomastorp.nest-protect/"><img src="docs/images/badge-homey.svg" alt="Homey: App Store"></a>
  <img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fthotorp%2Fhomey-nest-protect%2Fmain%2Fapp.json&query=%24.version&label=version&color=2ea44f" alt="App version">
  <img src="https://img.shields.io/badge/Homey%20Pro-%E2%89%A5%2012.2.0-475569" alt="Requires Homey Pro 12.2.0 or newer">
  <a href="https://addons.mozilla.org/firefox/addon/nest-protect-for-homey/"><img src="https://img.shields.io/badge/Firefox-setup%20helper-FF7139?logo=firefoxbrowser&logoColor=white" alt="Firefox: setup helper"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

**[Installation](#installation)** · **[Screenshots](#screenshots)** · **[Capabilities](#capabilities)** · **[Flow cards](#flow-cards)** · **[Authentication](#authentication)** · **[After January 2027](docs/AFTER_NEST_2027.md)** · **[Development](#development)**

**Nest Protect for Homey** brings smoke, CO and heat alarms from Nest Protect to Homey Pro
in real time. Nest holds the connection open and answers the moment something changes, so
an alarm reaches Homey in the same second the unit starts sounding.

> [!WARNING]
> Nest Protect sounds locally and interconnects with its siblings regardless of this app.
> Treat Homey as notification and automation on top of that, never as part of the safety chain.

## Highlights

- **Real time.** Alarms are pushed to Homey, not picked up at the next poll.
- **Three hazards.** Smoke, CO and heat each have their own alarm.
- **Early warnings kept apart.** Heads-up is a separate trigger, so a Flow that unlocks a door
  on fire does not run on a wisp of steam.
- **Home and Away.** Follows Nest's own state for the house.
- **Nest Temperature Sensors.** Added as their own devices.
- **Ready for the shutdown.** When home.nest.com closes on 25 January 2027 the app
  [switches to Google Home by itself](docs/AFTER_NEST_2027.md).
- **13 languages.**

## Installation

1. Install [Nest Protect from the Homey App Store](https://homey.app/a/com.thomastorp.nest-protect/).
2. Sign in to Nest with **Firefox**, not Chrome or Edge. The reason is under
   [Authentication](#authentication).
3. Copy the two sign-in values into the app settings. The optional
   [setup helper for Firefox](https://addons.mozilla.org/firefox/addon/nest-protect-for-homey/)
   does it with one click.
4. Add your devices in Homey.

## Screenshots

<p>
  <a href="docs/screenshots/device.png"><img src="docs/screenshots/device.png" alt="A mains-powered Nest Protect" width="250"></a>
</p>

A mains-powered Protect. Battery-powered units do not carry the Home tile.

## Capabilities

| Capability | Source |
| --- | --- |
| `alarm_smoke` | `smoke_status` at emergency level |
| `alarm_co` | `co_status` at emergency level |
| `alarm_heat` | `heat_status` at emergency level |
| `alarm_battery` | Nest's own `battery_health_state` |
| `alarm_tamper` | `removed_from_base` |
| `measure_voltage` | `battery_level`, in volts |
| `presence` (Home) | the house's Home/Away state (`structure.away`), mains-powered units only |

Nest reports three levels per hazard: clear, heads-up, and emergency. Only
emergency raises the alarm capability. Heads-up is surfaced separately, so a
flow that unlocks a door on fire does not fire on a wisp of steam.

Battery is reported as **voltage, not percentage.** Nest gives millivolts
without stating what empty means, and an invented percentage scale would look
more precise than it is. `alarm_battery` carries Nest's own verdict on when it
matters.

Home is a house-level signal, not motion and not per room. It follows Nest's own
Home/Away state for the whole home, which Nest decides from phone locations and
the mains-powered Protects, so only those units carry the tile. Nest waits about
an hour without activity before switching to Away, and is quick back to Home.
Flow cards fire when the house becomes Home or Away. Nest sends no real-time
motion from a Protect through this API.

### Nest Temperature Sensors

Since 1.5.0, Nest Temperature Sensors can be added as their own devices, with
`measure_temperature` and `measure_battery`. They arrive through the same
connection as the Protects, in Nest's `kryptonite` bucket, and are kept entirely
apart from the alarm logic.

Nest keeps serving a sensor's last reading after it stops reporting, for
example on a flat battery. The app reads `last_updated_at` and marks a sensor
unavailable once it has been silent for six hours, rather than showing a frozen
temperature as if it were live. The limit is deliberately generous until real
reporting intervals are known.

## Flow cards

| Type | Card |
| --- | --- |
| Trigger | Any Nest Protect started alarming, The last Nest Protect stopped alarming |
| Trigger | A hazard warning started |
| Trigger | The house became Home, The house became Away |
| Trigger | Connection to Nest changed |
| Trigger | Stopped reporting, Started reporting again (Temperature Sensor) |
| Condition | Nest is / is not connected |
| Condition | The house is / is not Home |
| Condition | Temperature is / is not above a level |
| Condition | The sensor is / is not reporting |
| Action | Fetch everything from Nest now |

## Authentication

Google removed API-key access, so the only way in is a session cookie plus the
`issueToken` URL, both extracted manually from a signed-in browser session.

**The cookie is a full Google account session credential, not a Nest-scoped
token.** Anyone holding it holds the account. Keep it out of screenshots,
version control and bug reports. It stops working if you sign out of that
browser session or change your password. Signing out of Google in the browser
profile you captured from ends every session from that profile, including older
captures with different session keys, so the copy in Homey goes with it.

**Use Firefox.** Since 2026, Chrome and Edge on Windows bind Google sessions
to the computer's TPM (Device Bound Session Credentials). The short-lived
`__Secure-3PSIDTS` cookie can then only be renewed by that browser, so values
copied from it stop working after about two and a half hours, reliably on the
third hourly renewal. The app cannot renew it, and stripping the cookie makes
Google reject the session at once (tried in 1.3.5, reverted in 1.3.6). Firefox
does not implement DBSC. Copy the values right after signing in, then close the
window without signing out.

Use a Firefox profile you don't browse with every day (`about:profiles`).
A capture from a profile that is also used for Gmail, YouTube and the like has
been reported to drop within hours, while one from an otherwise idle profile
was still running after a month. Firefox refreshes the session itself while
you browse, and the copy in Homey seems not to survive that.

The app writes rotated cookies back to its settings automatically. Google
rotates them on every sign-in, and a client that keeps sending the original
gets logged out within a few cycles.

## Why it uses the Nest app's own API

Google's Smart Device Management API, the supported and documented way to reach
Nest devices, **does not cover Nest Protect at all.** It exposes thermostats,
cameras, doorbells and displays. Smoke alarms have never been included.

The only route left is the legacy Nest API that the Nest app itself uses. This
app takes that route, and does one thing with it: Protect, properly.

## Development

```bash
npm test
```

Tests run against real device payloads captured from live hardware, with
identifiers anonymised. No network access required.

Version history is in [.homeychangelog.json](.homeychangelog.json).

## Credits

Protocol research from [iMicknl/ha-nest-protect](https://github.com/iMicknl/ha-nest-protect)
(MIT), which builds on [chrisjshull/homebridge-nest](https://github.com/chrisjshull/homebridge-nest).
This is an independent JavaScript implementation for Homey.

## Disclaimer

Unofficial and undocumented. Not affiliated with Google or Nest. The endpoints can change
or disappear without warning. Product names and logos belong to their owners. The Homey logo
is a trademark of Athom B.V.

## License

MIT, see [LICENSE](LICENSE).
