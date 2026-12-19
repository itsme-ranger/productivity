# Handoff: offline-first personal time tracker

Continued from the "Safari bookmarks management" session on another machine. Full chat: `session-history.md`.

## Existing system
- `macro.gs`: Apps Script web app (`doGet`, `?timer_type=&state=&additional_state=`) that starts and stops timers.
- `Work meter (Responses).xlsx`: one log sheet per activity, `aggregate`, `HOME` weekly dashboard, `Adjuster` weekly targets. Data since Nov 2023, about 10,000 rows.
- Auto break: a non-work timer on a weekday 09:00-18:00 adds a -1 entry to work.
- Script bugs noted: unbraced `if (notes != null)`, global `day`, `x != x_sheet` compares a number with a 2D array, `#REF!` rows in `aggregate`, some timers stuck open.

## Requirements
1. Record offline, sync later.
2. Subcategories (`biz.create-deck`).
3. Record invalid taps too (double start or stop).
4. Works on Mac (macOS 13), iPhone and Android.
5. In-app Summary, kept in sync.

## Proposed design (not yet explicitly approved)
- Installable web app (PWA) on free hosting; Google Sheets + Apps Script `doPost` with a secret key and de-duplication by `event_id`.
- Sheets: `events`, `sessions`, `categories`, `targets`, `summary`, `HOME`, `legacy-*`.
- `events`: event_id, client_ts, server_ts, device, action (start/stop/cancel/note/edit), category, multiplier, status (ok/ignored_already_running/ignored_not_running/superseded), note.
- `sessions`: session_id, category, top, start, end, dur_h, multiplier, eff_h, source, week_start, flags.
- `categories`: path, label, active, pauses_work, color, order. `targets`: week_start, category, target_h, note.
- `summary`: week_start, category, target_h, done_h, carry_in_h, deficit_h, left_today_h, daily_target_h. Computed once by Apps Script; read by HOME and the app.
- Weekly hours formula: `=SUMIFS(sessions!H:H, sessions!C:C, $B4, sessions!J:J, $L$7)`

## First-version screens
- **Home:** sync bar, running timers with STOP, category grid with subcategory picker, recent shortcuts, today's log.
- **History:** sessions by day, filter, edit/cancel/note.
- **Summary:** this week vs target, earlier weeks, 12-week trend, today's timeline, "as of HH:MM".
- **Settings:** secret key, device name, sync now, pending events, JSON export.
- Also: 5s undo, "new version" banner, light/dark.

Later: more charts, iOS Shortcut, reminders, in-app category editing, Capacitor/TestFlight.

## Status (2026-12-18)
First version built in `app/` (see `app/README.md`). It supersedes the design above where they differ: one synced event log, with all totals computed by `logic.js` in both the app and Apps Script.
Decided: per-day pace uses days left in the week; carry-over on categories only; history imported; parallel timers; split at midnight.
Tested locally only. Not yet: connected to the real Sheet, hosted, or tried on phones. Session notes not built.
