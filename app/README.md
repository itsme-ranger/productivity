# Time Tracker

Offline-first web app. Data stays on the device and syncs to your Google Sheet.

Try it locally: `python3 -m http.server 8321 --bind 127.0.0.1` in this folder, then open http://127.0.0.1:8321
Tests: `node tests/logic.test.js`

## Connect the Google Sheet (try on a copy of the sheet first)
1. Extensions → Apps Script. Add a file `Logic` and paste `logic.js`. Add a file `Sync` and paste `apps-script/Sync.gs`.
2. Run `setupSync` and copy the secret key from the log.
3. Run `importHistory` to copy old records (optional).
4. Deploy → New deployment → Web app. Execute as: me. Access: anyone.
5. In the app, Settings: paste the web app URL and the key, and name the device.

## Install on devices
Host the files of this folder over HTTPS, then: iPhone Safari → Share → Add to Home Screen.
Mac and Android: Chrome → Install. Bump `VERSION` in `sw.js` on each release.

## Behaviour
- Weeks start Monday, Asia/Jakarta time. Per day needed = hours left ÷ days left, including today.
- A target repeats weekly until changed. Only category targets add up to the total.
- Carry-over: unfinished hours of categories that have it on; can be overridden per week.
- Manual entries from the old Google Form are not imported.
