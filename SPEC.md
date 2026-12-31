# homebridge-generac SPEC

Source of truth for the plugin. Every build updates this file, README.md and CHANGELOG.md. UI copy lives in section 11.3 and is used verbatim.

Status: draft 1, September 15, 2026. Auth flow validated live on September 15, 2026.

## 1. Overview

**homebridge-generac** (display name "Generac for Homebridge") exposes the standby generators on a Generac Mobile Link account to HomeKit. It is read only.

Each generator becomes one accessory with:
- **Running** contact sensor: open while the engine runs.
- **Fault** contact sensor: open on Warning status, active alarms or warnings, or the control switch in OFF.
- **Maintenance Due** contact sensor: open when Generac flags service.
- **Battery** service: starting-battery voltage as a level plus HomeKit's low-battery flag.

Each propane tank monitor becomes one accessory with a **Low Fuel** contact sensor and a **Battery** service that shows the tank level.

Optionally, one **Attention needed** occupancy sensor for the platform, on while the plugin cannot sign in.

Successor to the unmaintained `homebridge-mobilelink`. Ground-up rewrite; no code shared.

## 2. Scope

### 2.1 In scope for 0.1.0
1. One Mobile Link account per Homebridge instance.
2. Sign-in from the settings page (email, password, then an SMS, authenticator or email code), or from the CLI.
3. Generators (apparatus type 0).
4. Adaptive polling with backoff.
5. Per-generator display name override.
6. Settings page on the Homebridge plugin shell.
7. Exercising sensor with retroactive detection from the last-exercise event.
8. Propane tank monitors (apparatus type 2), added in 1.1.0.

### 2.2 Deferred
1. Remote start, stop or exercise. No command endpoint has been validated and the plugin stays read only until one is.
2. Multiple accounts.

### 2.3 Never
1. Storing the Mobile Link password anywhere.
2. Sending `Authorization: DPoP` to the resource server (section 5.3).
3. Using Generac's logo, wordmark, brand orange or the `heroImageUrl` asset.

## 3. Names and versions

- npm: `homebridge-generac`. GitHub: `arodbuilds/homebridge-generac`, default branch `latest`.
- Platform alias in config.json: `Generac`. Default `name`: `Generac`.
- Display name in package.json (`displayName`): `Generac`. Banner, README title and settings-page banner: `Generac for Homebridge`.
- Versioning: `0.1.0-beta.1` first, betas on the npm `beta` tag, then `1.0.0` as first stable.
- Node `^20.18.0 || ^22.10.0 || ^24.0.0 || ^26.0.0`. Homebridge `^1.8.0 || ^2.0.0-beta.0`.
- CI tests on Node 20, 22, 24 and 26.
- Runtime dependencies: `@homebridge/plugin-ui-utils` only. Auth and HTTP use Node built-ins.
- License Apache-2.0, copyright line "Copyright 2026 Alex Rodriguez (arodbuilds) https://alex-rodriguez.com". NOTICE credits the ha-generac auth flow (sslivins, pjordanandrsn) and homebridge-mobilelink (Nicholas Penree).

## 4. Authentication

### 4.1 Flow
Generac moved Mobile Link login to Auth0 on April 21, 2026. The tenant is `auth.ecobee.com` (Generac owns ecobee). The plugin performs the iOS app's flow:

1. `GET /authorize` with PKCE (S256), `dpop_jkt` = thumbprint of a fresh P-256 key, `client_id` = the iOS app's, `redirect_uri` = the app scheme, `audience https://prod.ecobee.com/api/v1`, `scope openid email offline_access invoke:api`, `prompt=login`. Follow the 302 to `/u/login/identifier` and keep its `state`.
2. `POST /u/login/identifier?state=` with `username`, `js-available=true`, `webauthn-available=true`, `is-brave=false`, `webauthn-platform-available=true`, `action=default`. Expect 302 to `/u/login/password`.
3. `POST /u/login/password?state=` with `username`, `password`, `action=default`. Expect 302 to `/authorize/resume`. A 400 with no `data-error-code` means the password was never reset after April 21, 2026 (Generac did not migrate password hashes).
4. `GET /authorize/resume?state=` in a loop (max 3):
   - 302 to the app scheme: take `code`, done.
   - 302 to `/u/mfa-sms-challenge`, `/u/mfa-otp-challenge` or `/u/mfa-email-challenge`: ask the user for the code; `POST` it with `state`, `code`, `action=default`. Wrong code re-presents the challenge; allow three tries.
   - 302 to any other `/u/mfa-*`: unsupported factor (push, WebAuthn, voice). Fail with the copy in 11.3.
   - 302 to `/u/custom-prompt/*`: `POST state, action=default` once to accept; continue.
5. `POST /oauth/token` (JSON) with `grant_type=authorization_code`, `code`, `code_verifier`, `redirect_uri`, and a `DPoP` proof header. On `400 use_dpop_nonce`, retry once with the returned `dpop-nonce`.

All login requests carry the iOS Safari user agent; token and API requests carry the Mobile Link CFNetwork user agent. A cookie jar is required across steps 1 to 4; the final hop is an app-scheme URL, so all redirects are followed manually.

### 4.2 Refresh
`POST /oauth/token` with `grant_type=refresh_token` and a DPoP proof. Access tokens last 7200 s. The plugin refreshes 120 s before expiry and never re-logs-in on its own.

**Rotation.** Treat every refresh token as single use. On September 15, 2026 two refreshes returned the same token, but by December 2026 sign-ins failed on their second use of the login token (section 16, December 17, 2026), which is how Auth0 behaves with refresh token rotation on: each answer carries a replacement, the token just used is dead, and using it again revokes the whole sign-in. So:
1. When an answer carries a different `refresh_token`, it is written to the credentials file before the access token is used, and is the one spent next. Nothing is written when the server does not rotate.
2. Before each refresh the file is read again, so a token rotated by `homebridge-generac status` is picked up.
3. The DPoP key is new with every sign-in and stays the same across rotations, so it identifies the sign-in. A file holding another key (a new sign-in) is never overwritten, and a removed file (Disconnect) is never recreated.
4. If the write fails, the plugin warns once, keeps the new token in memory, does not go back to the stale one on disk, and tries the write again with the next request.

**Lifetime.** ha-generac reports that a sign-in ends about 90 days after login however often it is refreshed. Not confirmed here. When it ends, section 4.3 applies.

### 4.3 Revocation
Changing the Mobile Link password revokes the refresh token (validated September 15, 2026: `403 invalid_grant "Unknown or invalid refresh token"`). Reusing a rotated token gives the same answer, so the message alone does not tell the cause. On `invalid_grant` the plugin enters **Reconnect needed**: logs once at error level, turns the Attention needed sensor on if enabled, marks sensors not responding, and retries the refresh hourly in case the token was merely delayed. It never asks for a password.

### 4.4 Storage
Credentials live outside config.json at `<homebridge storagePath>/homebridge-generac/credentials.json`, mode 600, written atomically (temp file plus rename):

```json
{ "email": "you@example.com", "refresh_token": "…", "dpop_private_key_pem": "…", "created_at": "2026-09-15T15:22:34Z" }
```

`refresh_token` is replaced in place on rotation (section 4.2); `created_at` stays the time of the sign-in, so the plugin's own write is not mistaken for a new one. A write by root keeps the file's owner, and a symlinked file is written through the link.

The platform re-checks this file every 60 s while it has no working client, so a sign-in from the settings page takes effect without a restart. A saved key that cannot be used (damaged, or not a P-256 private key) never throws out of the plugin: it is Reconnect needed, logged once at error level, with no requests made until the file holds another key. Fallback read locations, in order: `credentialsPath` from config if set; `~/.homebridge/homebridge-generac/credentials.json`.

## 5. Mobile Link API

Base `https://app.mobilelinkgen.com/api/v5`. Bearer auth. `Accept: application/json`.

### 5.1 Endpoints
- `GET /Apparatus/list` → array of apparatus summaries. Fields used: `apparatusId`, `type`, `name`, `serialNumber`, `modelNumber`, `apparatusStatus`, `isConnected`, `showWarning`, and for a tank monitor the `properties` entry of type 3.
- `GET /Apparatus/details/{id}` → full detail. See the fixtures `test/fixtures/details-generator-ready.json` and `test/fixtures/details-tank-online.json`. Returns 500 for non-Generac devices (linked ecobee), which the plugin treats as skip, not failure.

### 5.2 Apparatus types
| type | meaning | handling |
|---|---|---|
| 0 | generator | accessory |
| 1 | unknown | log once, skip |
| 2 | propane tank monitor | accessory |
| 7 | linked ecobee thermostat | log once as skipped, never call details |

### 5.3 Bearer, not DPoP
The access token is DPoP-bound (`cnf.jkt`) but the resource server does not implement DPoP. `Authorization: DPoP` with a valid proof returns 401. Send `Authorization: Bearer <token>` to the API and DPoP proofs only to `/oauth/token`. This is documented inline in `api.ts` and must not be "fixed."

### 5.4 Rate limits
Generac rate-limits per account and has publicly objected to third-party polling. The plugin logs in never, refreshes at most every ~2 hours, and polls per section 8.

### 5.5 Time limits
Every request has a limit of its own, answer body included: 30 s for the API and for each sign-in step, 60 s for `/oauth/token`. The token endpoint gets longer because an answer that is given up on can carry the only copy of a replacement refresh token (section 4.2). A timeout is an ordinary poll failure (section 8).

## 6. Data model

`toGeneratorState(detail, list, options)` in `model.ts` is pure and fixture-tested.

- `apparatusStatus`: 1 Ready, 2 Running, 3 Exercising, 4 Warning, 5 Stopped, 6 Communication Issue, 7 or 0 Unknown. `statusLabel` and `statusText` from the payload are shown in the UI when present.
- Properties are keyed by numeric `type`, never by `name`: 70 Battery Voltage (string "13.6"), 71 Engine Hours (number), 95 Exercise Minutes (string, minutes past midnight: 605 = 10:05 AM), 88 Fuel Type (string enum: 1 natural gas; 2 and 3 presumed propane and diesel), 32 Hours of Protection (number). Values are coerced from mixed string and number.
- `fault` is true when any of: status Warning; status Stopped and `faultOnStopped`; status Communication Issue or `isConnected=false` and `faultOnDisconnected`; `showWarning`; `alarms[]` non-empty; `warnings[]` non-empty; `currentAlarm` not "0". `faultReasons[]` lists which.
- `maintenanceDue` = `hasMaintenanceAlert || maintenance[].length > 0`.
- `exercising` = status 3. `lastExerciseAt` = `alert.timestamp` when `alert.eventType` is 42, else null. The event is recorded at exercise completion (observed: 10:06 for a 10:00 start).
- `connected` = `isConnected`.
- Battery percent = linear map of volts from 11.8 (0) to 12.8 (100), clamped. Low = volts ≤ `batteryLowVoltage`. Charging state reported as Not chargeable.
- `weather.temperature` may be F or C; normalised to F for display only.

`toTankState(detail, list)` maps a propane tank monitor. Its readings are in `tuProperties`, keyed by numeric `type` like the generator's `properties`: 9 Fuel Tank Level (number, percent), 7 Threshold 1 (string "30", percent), 11 Last Reading Time (ISO string). Also seen and not used: 0 fuel type, 1 capacity (string "500"), 2 orientation, 3 what the tank feeds, 17 the monitor's own battery (string "good").

- `fuelPercent` is type 9 clamped to 0 to 100, null when absent. `low` is `fuelPercent` at or below type 7, or at or below 30, Mobile Link's own default, when the payload carries no threshold.
- `connected` is true when the `status` of the list summary's Device property (`properties` type 3, an object) is "Online", in any case, and false for any other status. Only when there is no such status does `isConnected` decide. The details payload does not carry this property. A tank monitor always reads `apparatusStatus` 0 and has no `lastSeen` or `serialNumber`, so `lastReading` stands in for the first and the apparatus id for the second.

## 7. HomeKit model

One `PlatformAccessory` per generator, UUID from `homebridge-generac:generator:{apparatusId}`. Display name = `generators[].name` override if present, else the Mobile Link name.

Services:
1. AccessoryInformation: Manufacturer "Generac", Model = productInfo Description (e.g. "22KW/999 GUARD-NO T/SW AL") else `modelNumber`, SerialNumber, FirmwareRevision = the numeric part of the plugin version ("0.1.0" for "0.1.0-beta.1"), since HAP truncates pre-release suffixes.
2. ContactSensor subtype `running`, name "{Name} Running". Open (CONTACT_NOT_DETECTED) while `running`.
3. ContactSensor subtype `fault`, name "{Name} Fault". Open while `fault`.
4. ContactSensor subtype `maintenance`, name "{Name} Maintenance Due". Open while `maintenanceDue`.
5. Battery: BatteryLevel, StatusLowBattery, ChargingState NOT_CHARGEABLE. Added when the unit first reports a voltage. A restored one is removed when the first answer after a start carries none. When a later answer carries none, its getters answer No Response.
6. ContactSensor subtype `exercising`, name "{Name} Exercising", created when `exerciseSensor` is true. Opens when a poll observes status 3, or when `lastExerciseAt` changes to a newer value than the one persisted in state.json (retroactive). Stays open until both the status has left 3 and `exerciseHoldMinutes` have elapsed since the last trigger. On first run the current `lastExerciseAt` is recorded without opening the sensor. Live detection relies on the exercise watch window (section 8), which runs from 10 minutes before the exercise time until 20 minutes after it.

One `PlatformAccessory` per propane tank monitor, UUID from `homebridge-generac:tank:{apparatusId}`, named by the same rule. Services:
1. AccessoryInformation: Manufacturer "Generac", Model = `deviceType`, SerialNumber = the apparatus id.
2. ContactSensor subtype `low-fuel`, name "{Name} Low Fuel". Open while `low`. `StatusActive` = `connected` and a level is present. No `StatusFault`.
3. Battery: BatteryLevel = the tank level, StatusLowBattery = `low`, ChargingState NOT_CHARGEABLE. HomeKit has no tank level service, and the Battery service cannot trigger an automation, hence the contact sensor. Both services come from the level, so after a payload without one their getters answer No Response until a payload carries it again.

Every contact sensor of a generator carries `StatusActive` (= `connected`, and false while the state is not current) and `StatusFault` (= `fault`). ConfiguredName is set once and never overwritten so the user's Home app renames stick.

Getters return the last state while it is current. Otherwise the getters of ContactSensorState, StatusFault, BatteryLevel and StatusLowBattery throw `HapStatusError(SERVICE_COMMUNICATION_FAILURE)`, which the Home app shows as No Response, and `StatusActive` is false. The state is not current:
1. on a restored accessory, from `configureAccessory` until its first good details answer (`reachability.ts`), since Homebridge restores the values of the previous run;
2. after three failures in a row, of the poll or of that one device (section 8);
3. in Reconnect needed and after Disconnect, at once.

The next good answer for the device makes it current again. `update()` pushes every poll and is not gated on identity fields.

Platform-level optional accessory: OccupancySensor "Generac Attention Needed" (UUID `homebridge-generac:attention`), created only when `attentionSensor` is true, occupancy detected while in Reconnect needed. Removed when the setting is turned off.

Hold after a start: HomeKit automations run on a change, HAP sends a change only to controllers that are connected and subscribed, and the first poll runs before Homebridge has published the bridge. So for a sign-out found on start the sensor keeps reading not detected until 2 minutes after the start and at least 10 seconds after the first controller subscribes, or 10 minutes after the start when none does. Then it turns on. A sensor left on by the previous run goes back to not detected on start, so a restart while signed out alerts again. Later in the run the sensor turns on at once. Constants in `attention.ts`.

Not an Outlet, Switch or any other service. Rationale in README.

## 8. Polling and backoff

- Idle interval `pollIdleMinutes` (default 10, minimum 2). Used when no generator is active.
- Active interval `pollActiveSeconds` (default 90, minimum 60). Used while any generator is Running, Exercising or `fault`.
- One poll = `/Apparatus/list` then `/Apparatus/details/{id}` for each type-0 and type-2 apparatus. A details failure for one of them logs a warning and continues with the others. Three in a row for one device make its state not current (section 7) and leave the others alone; a list that leaves the device out counts the same.
- A tank level changes slowly, so its details are read at most once per idle interval, also while the active interval applies. A tank never starts the active interval.
- On any other failure: exponential backoff with ±20% jitter starting at the active interval, capped at 30 minutes. After three consecutive failures, no state is current (section 7).
- Removal: an accessory is removed only when at least three good lists in a row leave its device out and 24 hours have passed since the first of them. One list that has it starts the count again, and so does a restart. The first such list logs a warning. Constants in `platform.ts`.
- On `invalid_grant`: Reconnect needed state, retry hourly.
- A poll is triggered immediately when credentials appear or change on disk.
- Exercise watch window: when `exerciseTime` is set (or derivable from the API), poll at the active interval from 10 minutes before it until 20 minutes after it, every day, in the host's local time zone: 30 minutes a day at the active interval. It opens early because the unit can start before the time Mobile Link reports (section 16, September 26, 2026). A window that crosses midnight is handled: an exercise at 00:05 opens the window at 23:55 the day before. `WATCH_BEFORE_MINUTES` = 10 and `WATCH_AFTER_MINUTES` = 20 in `exercise.ts`.

## 9. Configuration (config.json)

```json
{
  "platform": "Generac",
  "name": "Generac",
  "pollIdleMinutes": 10,
  "pollActiveSeconds": 90,
  "batteryLowVoltage": 12.0,
  "faultOnStopped": true,
  "faultOnDisconnected": false,
  "attentionSensor": false,
  "exerciseSensor": true,
  "exerciseTime": "10:00",
  "exerciseHoldMinutes": 5,
  "debug": false,
  "credentialsPath": "",
  "generators": [
    { "apparatusId": 2053735, "name": "Blue Door" }
  ]
}
```

No secrets in config.json. `generators[]` holds only display-name overrides, for generators and propane tank monitors, and is written by the settings page's Rename. Unknown ids are ignored. `credentialsPath` is Advanced-only and absent from the settings page. `exerciseTime` is a 24-hour "HH:MM" string and optional; when absent the API's Exercise Minutes value is used as the default.

`config.schema.json` mirrors these keys with the labels and help from 11.3 and sets `customUi: true` (build 2).

## 10. UI server (build 2)

`src/ui/server.ts` on `@homebridge/plugin-ui-utils`, compiled with the platform and started through `homebridge-ui/server.js` (the file the Homebridge UI looks for), so it shares the auth, credentials and state modules. Endpoints:

| endpoint | request | response |
|---|---|---|
| `/status` | none | `{ account: { state: "not_connected" \| "checking" \| "connected" \| "reconnect_needed", email?, lastChecked? }, generators: [GeneratorState], tanks: [TankState], others: [{ type, name }], version }`. `checking` when credentials exist but state.json has no account entry newer than the credentials' `created_at`. |
| `/connect/start` | `{ email, password }` | `{ step: "code", method: "sms" \| "otp" \| "email" }` or `{ step: "done" }` or `{ error: "wrong_password" \| "unknown_email" \| "unsupported_factor" \| "network" }` |
| `/connect/code` | `{ code }` | `{ step: "done" }` or `{ error: "wrong_code" \| "too_many" \| "expired" }` |
| `/connect/cancel` | none | `{ ok: true }` |
| `/disconnect` | none | `{ ok: true }` (deletes credentials.json and clears the account section of state.json) |
| `/reset` | none | `{ ok: true }` (the Reset dialog: deletes credentials.json and state.json and leaves a `reset-pending` marker under the data directory; the platform removes every cached accessory on its next start and deletes the marker) |

Rename does not go through the server: it edits `generators[]` in the page through `homebridge.getPluginConfig()` and `updatePluginConfig()`; the host's SAVE persists it.

The login runs inside the UI server process. `/connect/start` calls `login()` with an `mfaPrompt` that returns a promise resolved by the next `/connect/code`. The pending login expires after 5 minutes (`expired`). The password is held in memory for the duration of `login()` and never written or logged. On success the server writes credentials.json; the platform picks it up within 60 s (section 4.4).

`/status` reads credentials.json and the platform's last state file `<storagePath>/homebridge-generac/state.json`, which the platform writes after every poll (generator states, other devices, timestamp, account state). The UI never calls Generac directly except during Connect.

## 11. Settings page (build 2)

### 11.1 Anatomy, top to bottom
1. Banner (shell banner component; the only place the plugin carries colour).
2. Intro paragraphs (11.3 A).
2a. Affiliation line, muted, directly under the intro (11.3 A). It is never in the footer.
3. "Mobile Link account" heading, one line of help, the account card in one of four states (11.3 B). Connect and Reconnect replace the card in place with the two-step flow (11.3 C).
4. "Generators" heading, one line of help, one card per generator, then one per propane tank monitor (11.3 D), or the empty line when there are neither. Under the cards, one "Also on your account" line per linked ecobee thermostat.
5. "Settings" heading and a single collapsed Disclosure (11.3 E). Nothing else shows when collapsed.
6. Closing line, CreditFooter (mark, name, version, site link with `?ref=generac`, issues link).

Desktop max width 800 px in the host modal; phone layout at 390 px collapses the 12-column grid to single column. Both host themes.

### 11.2 Shell invariants
Inherit `homebridge-notify-switch` `design/HANDOFF.md` and its SPEC 11.2 item 28 in full: no palette of its own, host variables for every colour, `:root` rules for anything that must win, iframe never scrolls, no `vh` or sticky, validation on blur with "{Label} is required.", sentence case, uppercase buttons from `text-transform` only, no em dashes, no emoji, placeholders italic "e.g." examples.

Generac additions:
- Status badges on the generator card use the host's success (Ready), info (Running, Exercising), danger (Fault) and secondary (Not responding) subtle variables.
- `crypto.randomUUID` is unavailable over plain http in the host; do not use it in the UI (Peloton build 3 finding).
- The Rename control is the card's footer button and edits in place; Save persists.
- The account card is redrawn from every `/status` response. The Connect flow replaces the card in place and hands control back to the card renderer when it ends; it never leaves a view of its own behind. The Disconnect question is page state, so a redraw keeps it open.
- Reset (Settings disclosure) calls `/reset`, then replaces the platform block with the defaults through `updatePluginConfig()`; the host's SAVE persists it and the restart that follows removes the accessories.
- Dialogs are never fixed-position overlays: the page sits in an iframe the host sizes to its content, so `position: fixed` pins to the iframe's own top and a dialog can land off-screen (Alex's pass, September 15, 2026). The Reset dialog renders inline directly below the Reset link and the Disconnect question inline on its card; after either opens, the page calls `scrollIntoView({ block: 'center' })` on it, which scrolls the host's modal (same-origin iframe).
- Dialogs and confirmations use the host's card surface and text variables in both themes; no white-on-dark cards.

### 11.3 Copy (verbatim)

**A. Intro**
- Banner title: `Generac for Homebridge`
- Banner tagline: `Standby generator status in the Home app`
- Intro 1: `Generac for Homebridge shows the standby generators on your Mobile Link account in the Home app. Each generator appears as a Running sensor, a Fault sensor, a Maintenance Due sensor, an Exercising sensor and a starting battery reading. A propane tank monitor appears as a Low Fuel sensor and a tank level.`
- Intro 2: `It is read only. It cannot start, stop or exercise the generator. Connect your account below and your generators are found for you.`
- Account heading: `Mobile Link account`
- Account help: `One account per Homebridge instance. Use the email and password you use in the Mobile Link app.`
- Generators heading: `Generators`
- Generators help: `Every generator and propane tank monitor on the account gets a card here. You can rename each one.`
- Generators empty: `No generators yet. Connect your Mobile Link account above and they appear here within a minute.`
- Settings heading: `Settings`
- Closing: `Your generators appear in the Home app as sensors. Add them to automations; for example, turn on a light when Running opens.`
- Affiliation: `Not affiliated with or endorsed by Generac Power Systems, Inc. Generac and Mobile Link are its trademarks. Uses Generac's undocumented Mobile Link API, which can change without notice.`

**B. Account card**
- Card title: `Mobile Link account`
- Not connected body: `Sign in once with your Mobile Link email and password. Your password is used to sign in and is not stored.`
- Not connected button: `Connect`
- Checking badge: `Checking`. No Connect button.
- Checking body: `Signed in. Homebridge picks up the new sign-in within a minute.`
- Checking slow line, added with no other change when `/status` still reports `checking` 120 seconds after the code step (or after the page first saw the Checking state): `Homebridge hasn't picked it up yet. Restart Homebridge from Power Options.`
- Connected badge: `Connected`
- Connected meta: `Last checked {relative time}`
- Disconnect link: `Disconnect`
- Disconnect question: `Disconnect this account? The plugin will stop updating your generators until you connect again.` Buttons `Disconnect` (danger) and `Keep`.
- Reconnect badge: `Reconnect needed`
- Reconnect body: `Mobile Link signed this plugin out. This happens after a password change or if Generac revokes access. Sign in again to resume updates.`
- Reconnect attention line (only when the sensor is on): `The Attention needed sensor is on in HomeKit until you reconnect.`
- Reconnect button: `Reconnect`

**C. Connect flow**
- Step 1 fields: `Email` (placeholder `e.g. you@example.com`), `Password` (help `Used once to sign in. Not stored.`)
- Step 1 buttons: `Sign in`, `Cancel`. Busy label `Signing in…`
- Wrong password: `Mobile Link rejected that password. If you haven't reset it since Generac's security update on April 21, 2026, reset it in the Mobile Link app, then try again.`
- Unknown email: `Mobile Link doesn't recognize that email.`
- Network: `Couldn't reach Mobile Link. Try again in a minute.`
- Step 2 title: `Enter your code`
- Step 2 body SMS: `Mobile Link texted a code to the phone on your account.`
- Step 2 body authenticator: `Enter the code from your authenticator app.`
- Step 2 body email: `Mobile Link emailed a code to {email}.`
- Step 2 second line: `Didn't get it? Cancel and sign in again.`
- Step 2 field: `Code` (mono, placeholder `e.g. 123456`)
- Step 2 buttons: `Continue`, `Cancel`
- Wrong code: `That code didn't work. Check for a newer message and try again.`
- Three failures (Continue disabled): `Too many attempts. Cancel and sign in again.`
- Expired: `That sign-in timed out. Cancel and sign in again.`
- Unsupported factor: `Your account uses a sign-in method this plugin can't complete. In the Mobile Link app, switch to text message or an authenticator app, then try again.` Single button `Cancel`.

**D. Generator card**
- Title: generator name; badge `Maintenance due` (warning) when flagged
- Subtitle lines: model; `S/N {serial}`
- Status badges: `Ready to run` (or Generac's `statusLabel` when present), `Running`, `Exercising`, `Fault`, `Not responding`
- Fault reasons, one per line, from `faultReasons` rendered as: `Switch in OFF`, `{n} active alarm(s)`, `{n} active warning(s)`, `Alarm code {code}`, `Warning status`, `Lost connection`
- Not responding note: `Mobile Link hasn't heard from this generator since {time}.`
- Rows: `Battery` `{volts} V` with badge `Low` at or below threshold; `Fuel` `{percent}%` with help `Propane models only` (row hidden on non-propane units); `Engine hours` `{n} h`; `Exercise time` `{time} weekly` (the configured `exerciseTime`, 12-hour, else the API value); `Last exercise` `{date} at {time}`; `Last seen` `{relative time}`
- Footer button: `Rename`. Inline field label `Name`, buttons `Save name`, `Cancel`. Required message `Name is required.`
- Propane tank card: title and Rename as on a generator card. Subtitle `Propane tank monitor`. Badges `Online` or `Not responding`, and `Low fuel` (warning) when low. Not responding note: `Mobile Link hasn't heard from this tank monitor since {time}.` Rows: `Fuel` `{percent}%` with help `Low at {percent}% or below`; `Last reading` `{relative time}`
- Also line: `Also on your account: ecobee thermostat "{name}" (already in HomeKit, skipped).`

**E. Settings (Advanced disclosure)**
- `Name` (required, default `Generac`)
- `Poll interval while idle (minutes)` default 10, min 2, help `Mobile Link updates every few minutes and limits how often you can check. Faster than this rarely helps.` Error `Minimum is 2 minutes.`
- `Poll interval while running or in fault (seconds)` default 90, min 60, help `Used while a generator is running, exercising, or reporting a problem.` Error `Minimum is 60 seconds.`
- `Low battery threshold (volts)` default 12.0, help `A healthy starting battery on charge reads 13.4 to 13.8 V.` Renders with one decimal place (12.0) on load and after blur and accepts one decimal on input. Error for more than one decimal: `Enter volts with one decimal place, for example 12.0.`
- `Treat Stopped as a fault` default on, help `Stopped means the control switch is in OFF and the generator won't start during an outage.`
- `Treat a lost connection as a fault` default off, help `Off by default. Wi-Fi drops are common and the sensors already show Not responding.`
- `Attention needed sensor` default off, help `Adds an occupancy sensor to HomeKit that turns on when the plugin needs you to reconnect.`
- `Exercising sensor` default on, help `Adds a sensor that opens while the weekly exercise runs, or when Mobile Link reports one finished. Use it to confirm the generator exercised this week.`
- `Exercise time` (HH:MM, 24-hour, optional, placeholder `e.g. 10:00`) help `When your generator's weekly exercise starts. Prefilled from Mobile Link; correct it if your unit starts at a different time. The plugin checks more often around this time every day.` Error `Enter a time as HH:MM, for example 10:00.`
- `Exercise hold (minutes)` default 5, min 1, help `How long the Exercising sensor stays open after an exercise is detected.` Error `Minimum is 1 minute.`
- `Debug logging` default off, help `Verbose logging. Your password is never logged, even with this on.`
- Reset dialog lines: `Signs out of Mobile Link and removes the saved sign-in.`, `Removes every generator and its sensors from the Home app.`, `Clears all settings on this page.`
- Confirmation input accepts RESET in any case.
- Reset done state (replaces the dialog after Confirm): title `Reset done`, body `Click Save, then restart Homebridge to remove the generators from the Home app. Reconnect your Mobile Link account afterwards if you want them back.`

**F. Shell strings** (the plugin shell's own copy, shared with the author's other plugins)
- Disclosure summary: `Advanced`
- Reset: button `Reset plugin to fresh install`, dialog title `Reset plugin to fresh install?`, prompt `Type RESET to confirm.`, button `Confirm`, text button `Cancel`, done toast `Signed out and reset. Click Save, then restart Homebridge.`
- Password field toggle: `Show`, `Hide`
- Required field: `{Label} is required.`
- Credit footer: `Made by Alex Rodriguez`, `alex-rodriguez.com`, `Report an issue`
- Relative times: `just now`, `1 minute ago`, `{n} minutes ago`, `1 hour ago`, `{n} hours ago`, `1 day ago`, `{n} days ago`
- Failures of the host itself: `Could not load the configuration.`, `Could not update the configuration.`

## 12. Logging

- Info: credentials source on start; generator added, restored or removed; every status, fault or connection transition with battery voltage; one-time lines for skipped devices.
- Warn: poll failures with HTTP status and retry delay; unreadable credentials with the fix.
- Error: `invalid_grant` once per episode with the reconnect instruction.
- Debug (when `debug`): auth step redirects (redacted, then truncated), token refresh events, per-poll timing.
- Never: passwords, refresh tokens, access tokens, DPoP keys, MFA codes, authorization codes, sign-in `state` values, any part of a response body.
- Never in the Homebridge log, debug included: the account email, serial numbers, apparatus ids, the JSON parser's message for a damaged credentials file (it quotes the file). Device names are logged.
- Redaction: every sign-in redirect that reaches a log line or an `AuthError` message goes through `redactUrl()` in `auth.ts` first, then `truncate()` (160 characters). `redactUrl()` replaces the values of the `code`, `state`, `nonce`, `code_challenge`, `code_verifier`, `id_token`, `access_token` and `refresh_token` parameters, in the query and in a `#fragment`, with `REDACTED` and keeps the key names, so a line still shows the shape of the redirect: `302 -> com.generac.mobilelink.auth0://…/callback?code=REDACTED&state=REDACTED`. A failed `refresh`, which reaches the Homebridge log, puts only the `error` code in the message, and only when it looks like one (`[a-z_]`, up to 40 characters). A failed `token` exchange, which only the CLI prints, puts `error` and `error_description`. Neither ever carries the whole payload or an HTML body.
- CLI `homebridge-generac login`: when a sign-in step fails it prints the step, the HTTP status and the Auth0 error code, and writes no file. With `--debug` it also saves the page to `<step>-<status>.html`, mode 600, in a `debug` folder (mode 700) next to the credentials file: `<storage>/homebridge-generac/debug/` by default (the same storage path the credentials use), or beside the `--out` file. Before writing, `redactBody()` applies the `redactUrl()` rules to every URL in the page and redacts the same keys as hidden form fields (`<input name="state" value="…">`) and JSON fields, plus anything shaped like a JWT. Nothing is ever written to the working directory. Usage: `homebridge-generac <login [--out file] [--debug] | status [--creds file]>`.
- Captures (when `debug`): on any status change or a new `lastExerciseAt`, the raw details payload is written to `<storagePath>/homebridge-generac/captures/{ISO timestamp with colons replaced by dashes}-status{n}.json`, keeping the newest 10.
- Tank captures (when `debug`): when a tank monitor's connection changes, or the first look finds it offline, its list summary and details are written to `{ISO timestamp}-tank-online.json` or `{ISO timestamp}-tank-offline.json` in the same folder, keeping the newest 10 of these. They are redacted by an allow list in `captures.ts`: text is `REDACTED` unless its key or property is known to be safe (status, device type, levels, reading time), and so are numeric ids. Names, addresses, ids, serial numbers and dealers never reach the file.

## 13. Assets and branding

`assets/` holds the Claude Design export: `generac-512.png`, `generac-192.png`, `generac-mark.svg`, `generac-dark.svg`, `generac-light.svg`, `generac-footer.svg`, `generac-banner.png` (1280×320), `generac-social.png` (1280×640). Banner text: "Generac for Homebridge" and "Your standby generator in HomeKit. Status, battery, run hours and alerts from Mobile Link."

`assets/screenshots/` holds the masked README screenshots, rendered against a fake host with fictional data: `account-connected.png`, `connect-code.png`, `generator-ready.png`, `generator-fault.png` and `settings-advanced.png`. Screenshots never show a real email, serial number, address or account name. The banner and the screenshots are referenced from the repository and are not shipped in the npm package.

2026-09-25: Decided to keep the mark colour (#E8862B); the affiliation line and display name carry the non-affiliation.

## 14. Testing

- Unit, fixture-driven, no network: `model.ts` against `details-generator-ready.json` and synthesised Running, Exercising, Stopped, Warning, alarm, disconnected and maintenance variants; battery mapping; exercise time; property coercion.
- Auth unit: DPoP thumbprint known-answer against a fixed PEM; proof header and payload shape; `use_dpop_nonce` retry; `invalid_grant` classification; Auth0 error-code extraction; challenge path detection; redaction (a callback redirect logs `code=REDACTED`, an unexpected redirect's message carries no code or state value, a failed token exchange's message carries only `error` and `error_description`).
- CLI: `login` runs as a child process with `fetch` replaced by a scripted Auth0 (`test/cli-auth0-stub.ts`, loaded with `node --import`). No file is written without `--debug`; with it, the redacted page lands under the storage directory with mode 600.
- Rotation: a fake token endpoint with single-use refresh tokens, reuse detection and the DPoP binding (`RotatingAuth0` in `test/helpers.ts`) covers repeated refreshes, restarts, a second process, a newer sign-in, Disconnect, a failed write and `homebridge-generac status`.
- Attention needed sensor: mocked timers cover the hold after a start, a late hub, no hub, a recovery during the hold and a sign-out later in the run.
- API unit with mocked `fetch`: token cached until 120 s before expiry; concurrent calls share one refresh; 401 clears the token; 500 on details is per-apparatus.
- Platform unit: type routing (0 and 2 accessory, 7 log-once), name override, backoff schedule, invalid_grant hourly.
- A platform test that asserts the idle interval sets `platform.now` to a time outside the exercise watch window. On the real clock it fails from about 9:45 to 10:25 AM local time.
- Not current: `handleGetRequest()` on the real HAP characteristics covers a restart during an outage, an outage, one failing device, empty lists, a tank monitor and recovery from each.
- `.github/workflows/homebridge-checks.yml` runs Homebridge's certification checks on every push, from `homebridge/plugins`.
- Live on the Pi: `homebridge-generac status`; Homebridge log on first start; Home app sensors; a captured Exercising payload as the second real fixture.

## 15. Release plan

1. Build 1: source, tooling, CLAUDE.md, release workflow, tests, version 0.1.0-beta.1. Pi test via symlink from the Homebridge web terminal.
2. Build 2: state file consumer, UI server, settings page, `customUi`, Rename, Exercising sensor with watch window and retroactive detection, captures. Chrome pass on the Pi in both themes and at phone width.
3. Build 3: affiliation line moved, README with masked screenshots, SECURITY.md, CHANGELOG dated, release workflow with a one-time token fallback for the first publish. Then: GitHub pre-release `v0.1.0-beta.1` publishes to npm `beta` with provenance; switch the npm package to a GitHub Actions trusted publisher and delete the token; reinstall from npm on the Pi through the Homebridge UI; r/homebridge tester post.
4. Soak, then r/homebridge tester post, then `1.0.0`, then the Homebridge verification issue (keywords must include `supports-hap`).
5. Propane tank monitors: on hold until a tester with a tank monitor volunteers. Done in 1.1.0, see section 16, December 23, 2026.
6. 1.0.0: engines and CI on Node 20, 22, 24; beta defects fixed; README status line removed; GitHub release marked latest publishes to npm `latest`. Then the Homebridge verification issue.
7. 1.0.1 (build 5), during verification review: CLI `login` redaction and debug files under the storage directory only with `--debug` (section 12); exercise watch window opens 10 minutes early (section 8); Intro 1 names the Exercising sensor and drops the propane promise (11.3 A); propane tank support on hold, with every promise removed from the settings page, the log and the README (sections 2.2, 5.2, 11.3 D).
8. 1.0.2 (build 6), during verification review: engines and CI on Node 20, 22, 24 and 26 (section 3). No behaviour changes.
9. 1.0.3: rotated refresh tokens are kept (section 4.2) and the Attention needed sensor waits for home hubs after a start (section 7).
10. 1.1.0: propane tank monitors (sections 5.2, 6, 7 and 11.3 D), with redacted debug captures when one goes offline or comes back (section 12). Contributed in pull request #11.
11. 1.1.1: No Response while the state is not current (section 7), removal only after a day (section 8), damaged keys (section 4.4), time limits (section 5.5), less in the log (section 12), and Homebridge's own checks on GitHub (section 14).

## 16. Decisions and open items

- 2026-09-15: Contact sensors, not an Outlet. Stopped is a fault by default. Disconnected is not.
- 2026-09-15: Refresh-token-only runtime; the password is never persisted. Confirmed necessary: password change revokes the token, so a stored password would only enable a headless re-login that SMS MFA blocks anyway.
- 2026-09-15: Idle poll default 10 minutes (HA project settled on 15; Generac's cloud updates every few minutes). Active poll 90 s.
- 2026-09-15: Keep by property `type`, not `name`.
- 2026-09-15: Rename kept from Design; "hide sensors" dropped.
- 2026-09-15: Exercise time is a setting prefilled from the API, not derived from it (API said 10:05, unit starts at 10:00). Exercise detection is primarily retroactive via the eventType 42 timestamp; the watch window makes live detection likely rather than lucky.
- 2026-09-15: Live pass on the Pi passed both themes. Alex's Reset and Connect pass found two page defects, fixed in build 3: the account card did not leave the Connect flow's view after the code step, and the Reset dialog rendered off-screen. The platform side worked: new credentials were picked up within 41 seconds with no restart.
- Open: fuel type enum values 2 and 3 are presumed. Confirm on a propane unit.
- 2026-09-25: Icon colour kept as is; see section 13.
- 2026-09-19: Exercising sensor fired on the weekly exercise as designed; the eventType 42 timestamp advanced and the Notify Switch automation delivered. Live-vs-retroactive path not distinguished in the log; both are accepted.
- 2026-09-25: Verification requirements checked (May 5, 2026 revision): all met once engines include Node 24. homebridge-mobilelink is on the verified list but non-functional since Generac's April 21, 2026 auth change and unpublished since December 2023; the submission states that this plugin offers strictly more.
- 2026-09-26: Live test with debug on: the Homebridge log is clean. The CLI `login` still printed the authorization code and wrote debug pages to the working directory; both fixed in 1.0.1 (section 12).
- 2026-09-26: The unit started at 10:00 while the API reported 10:05, so the watch window opens 10 minutes early (it was 2) to cover a start before the reported time. With the prefilled 10:05, the window now opens at 09:55; before, fast polling began at 10:03 and the sensor only opened later through retroactive detection.
- 2026-09-26: Propane tank support is on hold with no planned release, until a tester with a tank monitor volunteers (the `tuProperties` open item above needs one). The settings page line, the Homebridge log line and the README no longer promise it. The 1.0.0 and 0.1.0-beta.1 CHANGELOG entries stay as they are, since they describe what shipped then.
- 2026-10-28: Node 26 entered Active LTS on October 28, 2026, so it is added to `engines` and CI to keep meeting the Homebridge verification rule that a plugin runs on every supported LTS version. Node 20 stays for now.
- 2026-12-17: Repeated sign-outs (Alex's install, and GitHub issue #8 on another). The plugin ignored the `refresh_token` in a refresh answer, so it spent the login token again on the next refresh or restart. The DPoP key was not the cause: both sign-in paths save it and every start loads it. ha-generac already keeps a rotated token the same way; its stored-password re-login is not adopted (section 2.3, and SMS MFA blocks it).
- 2026-12-17: A sign-out found on start never reached HomeKit, because the sensor turned on before any controller was connected. Checked with a real Homebridge 2.4.0 and a paired HAP controller: 1.0.2 sent no event, the hold sends one.
- 2026-12-23: Propane tank monitors are supported. The `tuProperties` shape comes from a live `lte-tankutility-v2` monitor and agrees with ha-generac (sslivins). `v5` list and details both answer for type 2.
- 2026-12-26: Threshold 1 (type 7) is the Fuel Level Warning: Mobile Link's web app shows and edits that property under that name, and uses 30 when it is missing. The default follows it.
- 2026-12-26: A tank monitor's connection comes from the list summary's Device status, as ha-generac reads it, not from `isConnected`. A live monitor reports "Online" there.
- 2026-12-31: Getters no longer return the last state for ever. Old values shown as current is what the Homebridge reviewers flag most, and a Fault sensor that reads fine during an outage is the worst case. No Response replaces the earlier rule that getters never throw.
- 2026-12-31: No made-up or kept readings. A generator without a voltage used to show its battery at 100 percent, and a tank kept its last level when a payload carried none.
- Open: an offline tank monitor has not been observed, so neither its status text nor its `isConnected` is confirmed.
- Open: rotation is inferred from the failures, not seen on the wire. With `debug` on, `[auth] token: Mobile Link replaced the refresh token` confirms it.
- Open: the 90-day sign-in lifetime ha-generac reports. The September 15, 2026 sign-in would have ended around December 14, 2026, so it may also explain the first outage. If confirmed, consider a warning before it ends.
