# Changelog

All notable changes to homebridge-generac are listed here. The format follows Keep a Changelog, and the project follows semantic versioning from 0.1.0-beta.1. The release notes of a version are its section here and nothing else. Dates are written US style.

## 1.1.1 (December 31, 2026)

### Changed

- When the plugin has no current data, the sensors now show No Response in the Home app instead of the last values: after three failed checks in a row, while signed out, and after a restart until the first good answer from Mobile Link. Status Active still turns off as before.
- The log no longer contains the account email, serial numbers, Mobile Link device ids or text from Mobile Link's error answers, with Debug logging on or off.
- Homebridge's own plugin checks now run on GitHub for every change.

### Fixed

- A wrong answer from Mobile Link, such as an empty device list, no longer removes your generators and tank monitors along with their rooms and automations. A device is removed only after it has been missing for a day.
- After a restart during a Mobile Link outage, the sensors no longer show the values of the previous run as current.
- When one generator or tank monitor keeps failing while the others work, its sensors no longer stay active with old values.
- A damaged sign-in file no longer causes an uncaught error. The plugin logs it once, asks you to sign in again, and turns on the Attention needed sensor if enabled.
- A generator that reports no battery voltage no longer shows its battery at 100 percent. It has no battery in the Home app until it reports one.
- A propane tank monitor that stops reporting its level shows No Response instead of the last level.
- Requests to Mobile Link now have a time limit, so one that never gets an answer cannot hold up the checks.

## 1.1.0 (December 26, 2026)

### Added

- Propane tank monitors. Each one on the account appears in the Home app with its tank level, shown as a battery percentage, and a Low Fuel contact sensor that opens at or below the tank's Mobile Link threshold, so a low tank can trigger an automation. The settings page shows a card for each, with Rename. Contributed by spaghetti-is-pasta. (#10, #11)
- With Debug logging on, a propane tank monitor that goes offline or comes back writes a debug capture, with names, addresses and ids redacted.

### Fixed

- Cards under Generators on the settings page no longer touch each other when there is more than one.

## 1.0.3 (December 17, 2026)

### Fixed

- The plugin no longer signs itself out of Mobile Link after a restart or its next token refresh. Mobile Link can replace the saved sign-in token when it is used; the plugin kept using the old one, which ended the sign-in. It now saves the replacement. If you are signed out now, sign in once more from the settings page after updating. (#7, #8)
- `homebridge-generac status` saves a replaced token too, so running it does not sign Homebridge out.
- The Attention needed sensor now triggers automations when the plugin finds itself signed out right after Homebridge starts. It used to turn on before your home hub had reconnected, so the hub never saw it change. After a start it now waits for a hub, at least 2 minutes, before it turns on.

## 1.0.2 (October 28, 2026)

### Changed

- Node 26 support. Node 26 became the active long-term support release on October 28, 2026, and the plugin now runs on Node 20, 22, 24 and 26. CI tests all four. Nothing else changes.

## 1.0.1 (September 26, 2026)

### Changed

- The exercise watch window now opens 10 minutes before the exercise time instead of 2, and still closes 20 minutes after it, so the plugin checks at the faster interval for 30 minutes a day. Mobile Link can report a later time than the one the generator keeps: one unit starts at 10:00 while Mobile Link says 10:05. With the prefilled time, the first minutes of the exercise were missed and the Exercising sensor only opened later, when Mobile Link recorded the finished exercise. Now the window opens at 9:55 for that unit.
- The intro on the settings page and at the top of the plugin's configuration lists the Exercising sensor and no longer promises a propane tank level.
- Propane tank monitors on the account are listed on the settings page and in the Homebridge log as not supported. Propane support is on hold with no planned release, so the plugin no longer says tank level support is coming.

### Fixed

- `homebridge-generac login` no longer shows the sign-in code or state in the terminal. Every redirect it prints shows REDACTED in place of the code, the state and any token, and a failed token request shows only the error and its description.
- `homebridge-generac login` no longer writes debug files to the folder you run it from when a sign-in step fails. It prints the step, the HTTP status and the error code instead. The new `--debug` option also saves the page, with codes, state and tokens redacted, to `homebridge-generac/debug/` in the Homebridge storage folder (mode 600).

## 1.0.0 (September 25, 2026)

First stable release, after a soak of the beta on a live install since September 16, 2026.

### Added

- Node 24 support. The plugin runs on Node 20, 22 and 24, and CI tests all three.
- After Confirm, the Reset dialog is replaced in place by a done state that says to click Save and restart Homebridge, and the Reset link is hidden until the page reloads.

### Fixed

- The Reset dialog in the Homebridge UI dark theme: it now uses the host's card colours instead of a white panel.
- The Reset confirmation accepts RESET in any case.

## 0.1.0-beta.1 (September 15, 2026)

First beta of Generac for Homebridge, a ground-up successor to homebridge-mobilelink.

### Added

- One accessory per generator on the Mobile Link account with a Running contact sensor, a Fault contact sensor, a Maintenance Due contact sensor, an Exercising contact sensor and a Battery service showing the starting battery level and the low battery flag. Every sensor reports Status Active from the generator's connection and Status Fault from the fault state.
- Fault opens on a Warning status, active alarms or warnings, an alarm code, the control switch in OFF (Treat Stopped as a fault, on by default) or a lost connection (Treat a lost connection as a fault, off by default). The reasons appear on the settings page and in the log.
- The Exercising sensor opens while the weekly exercise runs, or when Mobile Link reports one finished since the last check, so an exercise the plugin slept through is still detected. It stays open for the exercise hold time (default 5 minutes). Around the exercise time, from 2 minutes before until 20 minutes after, every day, the plugin checks at the faster interval.
- Optional Attention needed occupancy sensor that turns on while the plugin needs you to reconnect.
- A settings page in the Homebridge UI: connect the Mobile Link account (email, password, then the text message, authenticator or email code), see every generator with its status, fault reasons, battery, engine hours, exercise time, last exercise and last seen, rename generators, disconnect, change every setting, and reset the plugin to a fresh install. The page works in both Homebridge UI themes and at phone width.
- Sign-in from the settings page takes effect within a minute, with no restart.
- The `homebridge-generac status` and `homebridge-generac login` commands for terminal use.
- Polling every 10 minutes while idle and every 90 seconds while a generator is running, exercising or in fault, with backoff up to 30 minutes on failures. Sensors show Not responding after three failures in a row.
- Per-generator display names, kept together with renames made in the Home app.
- Propane tank monitors and linked ecobee thermostats on the account are listed on the settings page and skipped: tank level support is planned for 0.2.0, and ecobee thermostats are already in HomeKit.
- With Debug logging on, every status change writes the raw Mobile Link payload to `homebridge-generac/captures/` in the Homebridge storage folder, keeping the newest 10.

### Notes

- The plugin is read only. It cannot start, stop or exercise a generator.
- The Mobile Link password is never stored or logged. The plugin keeps a refresh token in `homebridge-generac/credentials.json` (mode 600) inside the Homebridge storage folder, outside config.json.
- Accounts created before April 21, 2026 need a password reset since then: Generac moved Mobile Link sign-in to a new system on that date and did not carry older passwords across.
- Changing the Mobile Link password signs the plugin out. The settings page then shows Reconnect needed; sign in again to resume updates.
- Accounts set up for push, voice or security-key sign-in cannot be completed by the plugin. Switch the account to text message or an authenticator app in the Mobile Link app first.
- The settings page shows the low battery threshold with one decimal place, and the Reset dialog opens directly below the Reset link.
