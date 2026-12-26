# Time Tracker (v5)

Offline-first web app. Data stays on the device, auto-backs up to persistent storage, and syncs to your Google Sheet.

Try it locally: `python3 -m http.server 8321 --bind 127.0.0.1` in this folder, then open http://127.0.0.1:8321
Tests: `node tests/logic.test.js` and `node tests/sync.test.js`

## Install / update over v4
Copy `index.html`, `style.css`, `logic.js`, `app.js`, `sw.js`, `README.md`, and `tests/` alongside your existing `manifest.webmanifest`, `icon-180.png`, `icon-192.png`, `icon-512.png`, and `apps-script/Sync.gs`.

- `sw.js` is bumped to `v5` and caches optional icons/manifest non-fatally so a missing `icon-512.png` will never break offline installation.
- **No `Sync.gs` schema changes needed** if your existing `Sync.gs` already has the v4 `ACTIONS` list (`start`, `stop`, `void`, `edit`, `import`, `cat`, `cat_order`, `move_cat`, `combo`, `target`, `carry`, `weights`, `stop_rule`, `alarm`, `pause_cfg`).
- Paste the latest `logic.js` into Apps Script `Logic.gs` so the Sheet summary gets the `remapWeekMap` collision fix.

## What changed in v5
1. **Separate Stop & Trigger buttons on Home (stop + trigger timers):**
   - Primary **Stop** button always stops only that timer.
   - Configured **Stop & Trigger** buttons appear beside Stop with a distinct outlined style and inline action labels (no hover-only tooltips), stopping the timer (plus any `Also stop` timers), starting `Auto-start` timers, and launching linked alarms plus matching `on stop`/`on start` alarms (deduped, loop-free).
   - Rules attached to a parent category (e.g. `biz`) now also appear on running subcategories (e.g. `biz.deck`) and stop the running subcategory cleanly.
   - Added a **Stop & switch...** button directly on every running timer card to stop and start another timer immediately (and optionally save it as a reusable button).
2. **Per-week targets without overwriting prior weeks:**
   - Added a week selector (`◀ Planning: YYYY-MM-DD ▶`) at the top of **Plan** governing Weekly targets, Carried-over overrides, Day weights, and Auto-pause rules.
   - Added **Scope** on Weekly targets: **From this week onward** (preserves all prior weeks) or **This week only** (auto-restores the prior active target on the next week if none was explicitly set there, with 1-tap Undo).
   - Added a collapsible **Target history by week** table under Weekly targets so every historical change stays visible.
3. **Auto-backup to persistent storage:**
   - Safely upgrades IndexedDB `tracker` from v1 to v2 without touching existing `events` — adding `backups` and `meta` object stores.
   - Automatically writes rotating JSON snapshots (up to 8 recent + 7 daily) to **IndexedDB** and **OPFS** (Origin Private File System, when supported), plus an optional user-linked local folder on desktop Chrome (`showDirectoryPicker`).
   - Runs automatically (debounced 15s after edits, flushed on background/`pagehide`, on startup if stale/changed, and mandatory `pre-restore` snapshot before any Replace restore).
   - Added **Saved auto-backup snapshots** in Settings (Merge / Replace / Download JSON) and an automatic recovery banner if `events` is ever empty while a persistent snapshot exists. Secret sync keys are never included in backups.
4. **Layout & bug fixes:**
   - Eliminated UTF-8 mojibake (all bell/alarm/play/stop icons encoded cleanly in ASCII/Unicode escapes).
   - Fixed cramped/wrapping forms, deep-indent overflow on 360px phones, history/tap row wrapping, iOS Safari `<details><summary>` rendering, and dialog closing before form validation.
   - Fixed `remapWeekMap` collision precedence on `move_cat`, safe `dataset.live` DOM updates, `sync()` loop safety guard, and `URL.revokeObjectURL` cleanup on JSON exports.
   - Note: `tests/logic.test.js` and `tests/sync.test.js` should be run with Node on your machine to confirm everything passes against your existing `apps-script/Sync.gs`.
