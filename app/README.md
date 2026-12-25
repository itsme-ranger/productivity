# Time Tracker (v4)

Offline-first web app. Data stays on the device and syncs to your Google Sheet.

Try it locally: `python3 -m http.server 8321 --bind 127.0.0.1` in this folder, then open http://127.0.0.1:8321
Tests: `node tests/logic.test.js` and `node tests/sync.test.js`

## Connect / update Google Sheet (try on a copy of the sheet first)
1. Extensions -> Apps Script. Replace file `Logic` with the latest `logic.js`.
   In your existing `Sync` (`apps-script/Sync.gs`), make sure `ACTIONS` includes the newer event actions:
   ```js
   var ACTIONS = [
     'start', 'stop', 'void', 'edit', 'import',
     'cat', 'cat_order', 'move_cat',
     'combo', 'target', 'carry', 'weights',
     'stop_rule', 'alarm', 'pause_cfg'
   ];
   ```
2. Run `setupSync` (first-time only) and copy the secret key from the log.
3. Run `importHistory` to copy old records (optional, first-time only).
4. Deploy -> New deployment (or Manage deployments -> New version) -> Web app. Execute as: me. Access: anyone.
5. In the app, Settings: paste the web app URL and the key, and name the device.

## Install / update on devices
Copy these files alongside your existing `manifest.webmanifest`, `icon-180.png`, `icon-192.png`, and `icon-512.png` over HTTPS, then:
iPhone Safari -> Share -> Add to Home Screen. Mac and Android: Chrome -> Install.
`VERSION` in `sw.js` is bumped to `v4`. (Note: if your host does not serve `icon-512.png`, remove `'icon-512.png'` from `FILES` in `sw.js`.)

## What's new in v4
- **Configurable auto-pause (`pause_cfg`):** Set auto-pause under Plan -> Auto-pause rule (enable/disable, choose target category, active Mon-Sun days, time window or All day, default behavior for categories without an explicit flag, apply from this week onward or across all history). `move_cat` automatically remaps `pauseCfg.targetCat` and `pauseByWeek`.
- **Collapsed `All categories` Summary card:** Starts collapsed like every category card, showing progress bar, done/goal, remaining, live status pill, `/eq` pace left, and eq-days right on the summary header, plus an Expand all / Collapse all toggle covering `__total__` and a note listing live top-level categories excluded for having no weekly target.
- **Named Stop buttons on Home:** Primary `Stop` button always stops only that timer (`stopOnly`); rules with `autoOnStop` or `showButton` appear as separate named buttons (`runRule`) so stop triggers never fire unexpectedly.
- **Reopen edited sessions (`x.end !== undefined`):** Clearing a session's end time (`end: null`) in `edit` now clears `s.end` and restores the session into `state.running`.
- **Service worker & backup v4:** `sw.js` bumped to `v4` (adds `icon-512.png` to cache list); JSON backups export `version: 4` while Restore accepts v3, v4, and legacy event arrays.

## What was added in v3
- Standalone countdown alarms & triggers (`alarm` events, Web Audio chime, vibration, snooze, ring banner).
- Category reorder (`cat_order`) and move/rename (`move_cat`).
- Collapsed-by-default Summary cards with 12-week trend sparkline and daily breakdown.
- Storage protection status + JSON backup/restore.
- Android-friendly split date + `HH:MM:SS` session editor.

## Behaviour
- Weeks start Monday, Asia/Jakarta time. Day weights repeat until changed (default Mon-Sat = 1, Sun = 0.5).
- A target repeats weekly until changed. Only top-level category targets add up to the total.
- Carry-over: unfinished hours of top-level categories that have it on; can be overridden per week.
- Manual entries from the old Google Form are not imported.
