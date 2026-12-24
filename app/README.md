# Time Tracker (v3)

Offline-first web app. Data stays on the device and syncs to your Google Sheet.

Try it locally: `python3 -m http.server 8321 --bind 127.0.0.1` in this folder, then open http://127.0.0.1:8321
Tests: `node tests/logic.test.js` and `node tests/sync.test.js`

## Connect / update Google Sheet (try on a copy of the sheet first)
1. Extensions → Apps Script. Replace file `Logic` with the latest `logic.js`. Keep `Sync` as your existing `apps-script/Sync.gs`.
2. Run `setupSync` (first-time only) and copy the secret key from the log.
3. Run `importHistory` to copy old records (optional, first-time only).
4. Deploy → New deployment (or Manage deployments → New version) → Web app. Execute as: me. Access: anyone.
5. In the app, Settings: paste the web app URL and the key, and name the device.

## Install / update on devices
Host the files of this folder over HTTPS, then: iPhone Safari → Share → Add to Home Screen.
Mac and Android: Chrome → Install. Bump `VERSION` in `sw.js` on each release (currently `v3`).

## What's new in v3
- **Standalone countdown alarms & triggers:** Manage countdown presets in Plan → Countdown alarms (sound chime via Web Audio API, vibration, snooze duration, optional auto-fire on timer start/stop, or trigger directly from a Stop rule). Includes a quick countdown on Home, pulsing visual ring banner, Snooze, +1m, and Dismiss.
- **Category reorder & move:** Use `↑` / `↓` buttons in Plan → Groups and subgroups to reorder at every level (synced via `cat_order`), and **Edit / Move** to reparent or rename a slug while migrating historical sessions, running timers, targets, carries, combos, stop rules, alarms, and orders in one undoable `move_cat` event.
- **Collapsed-by-default Summary cards:** Each category/combination card starts collapsed showing high-level progress, done/goal, remaining, and status pill; tap any card (or **Expand all**) to inspect daily breakdown, pace math, and the 12-week trend sparkline.
- **Storage protection & JSON backup/restore:** Settings displays persistent storage status and usage/quota with a button to request persistence, plus JSON backup export (without the secret sync key) and Merge / Replace restore (accepts v3 backup JSON and legacy event arrays).
- **Android-friendly session editor:** Edit History sessions with split date + `HH:MM:SS` text time inputs, quick **Set to now** / **Clear (running)** buttons, live duration preview, category filter, and 5-second Undo on edits/deletes.

## Behaviour
- Weeks start Monday, Asia/Jakarta time. Day weights repeat until changed (default Mon–Sat = 1, Sun = 0.5).
- A target repeats weekly until changed. Only category targets add up to the total.
- Carry-over: unfinished hours of top-level categories that have it on; can be overridden per week.
- Manual entries from the old Google Form are not imported.
