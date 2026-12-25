// Runs Sync.gs against a minimal in-memory stand-in for Google Sheets.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');

const sheets = {};
function sheet(rows) {
  return {
    rows,
    getLastRow: () => rows.length,
    clearContents: () => { rows.length = 0; },
    getRange(r, c, n, w) {
      const range = {
        setNumberFormat: () => range,
        getValues: () => Array.from({ length: n || 1 }, (_, i) => Array.from({ length: w || 1 }, (_, j) => (rows[r - 1 + i] || [])[c - 1 + j])),
        setValues: v => v.forEach((line, i) => line.forEach((x, j) => { (rows[r - 1 + i] = rows[r - 1 + i] || [])[c - 1 + j] = x; })),
      };
      return range;
    },
  };
}
const ss = { getSheetByName: n => sheets[n] || null, insertSheet: n => (sheets[n] = sheet([])) };
const ctx = vm.createContext({
  SpreadsheetApp: { getActive: () => ss },
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'secret' }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: { MimeType: {}, createTextOutput: t => ({ text: t, setMimeType() { return this; } }) },
  Logger: { log() {} },
});
for (const f of ['../logic.js', '../apps-script/Sync.gs']) vm.runInContext(fs.readFileSync(__dirname + '/' + f, 'utf8'), ctx);
const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).text);

assert.strictEqual(post({ key: 'nope', events: [] }).ok, false);
const t = Date.parse('2026-12-14T19:00:00+07:00');
const week = ctx.weekOf(t);
const events = [
  { id: 'a', ts: t, device: '=HACK()', action: 'start', cat: 'biz', data: {} },
  { id: 'b', ts: t + 3615000, device: 'mac', action: 'stop', cat: 'biz', data: {} },
  { id: 'w', ts: t + 3616000, device: 'mac', action: 'weights', cat: '', data: { week: week, weights: [1, 1, 1, 1, 1, 1, 0.5] } },
  { id: 'r', ts: t + 3617000, device: 'mac', action: 'stop_rule', cat: '', data: { id: 'sr1', name: 'Rest', cat: 'work', stopCats: [], startCats: ['biz'], autoOnStop: true, showButton: true } },
  { id: 'tg', ts: t + 3618000, device: 'mac', action: 'target', cat: '', data: { key: 'biz', week: week, hours: 13 } },
  { id: 'co', ts: t + 3619000, device: 'mac', action: 'cat_order', cat: '', data: { orders: { biz: 0, work: 10 } } },
  { id: 'mv', ts: t + 3620000, device: 'mac', action: 'move_cat', cat: '', data: { from: 'old', to: 'newcat' } },
  { id: 'al', ts: t + 3621000, device: 'mac', action: 'alarm', cat: '', data: { id: 'a1', name: 'Sprint', durationSec: 1500, snoozeSec: 300, triggerOn: 'manual', cat: '', sound: true, vibrate: true } },
  { id: 'pc', ts: t + 3622000, device: 'mac', action: 'pause_cfg', cat: '', data: { enabled: true, targetCat: 'work', days: [0, 1, 2, 3, 4], allDay: false, startMin: 540, endMin: 1080, defaultPauses: false, week: week } },
];
let out = post({ key: 'secret', since: 0, events });
assert(out.ok, out.error);
assert.strictEqual(out.cursor, 9);
assert.strictEqual(out.events[0].device, 'HACK()');
assert.strictEqual(sheets.app_summary.rows[0].length, 17);
out = post({ key: 'secret', since: 9, events }); // retry must not duplicate
assert(out.ok, out.error);
assert.strictEqual(out.events.length, 0);
assert.strictEqual(sheets.app_events.rows.length, 10);
assert.strictEqual(sheets.app_sessions.rows.length, 2);

// seconds preserved in app_sessions (3615s = 1h 0m 15s)
assert(Math.abs(sheets.app_sessions.rows[1][4] - 3615 / 3600) < 1e-9);

// history import is repeatable and keeps the subtracting rows
const d = h => vm.runInContext(`new Date(${t + h * 3600000})`, ctx);
sheets['work-records'] = sheet([['start', 'end', 'type'], [d(-48), d(-40), 1], [d(-47), d(-46), -1], [d(-30), '', 1]]);
ctx.importHistory();
ctx.importHistory();
assert.strictEqual(sheets.app_events.rows.length, 1 + 9 + 3);
assert.strictEqual(sheets.app_sessions.rows.length, 1 + 3);
console.log('all sync tests passed');
