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
const events = [
  { id: 'a', ts: t, device: '=HACK()', action: 'start', cat: 'biz', data: {} },
  { id: 'b', ts: t + 3600000, device: 'mac', action: 'stop', cat: 'biz', data: {} },
];
let out = post({ key: 'secret', since: 0, events });
assert(out.ok, out.error);
assert.strictEqual(out.cursor, 2);
assert.strictEqual(out.events[0].device, 'HACK()');
out = post({ key: 'secret', since: 2, events }); // retry must not duplicate
assert(out.ok, out.error);
assert.strictEqual(out.events.length, 0);
assert.strictEqual(sheets.app_events.rows.length, 3);
assert.strictEqual(sheets.app_sessions.rows.length, 2);

// history import is repeatable and keeps the subtracting rows
const d = h => vm.runInContext(`new Date(${t + h * 3600000})`, ctx);
sheets['work-records'] = sheet([['start', 'end', 'type'], [d(-48), d(-40), 1], [d(-47), d(-46), -1], [d(-30), '', 1]]);
ctx.importHistory();
ctx.importHistory();
assert.strictEqual(sheets.app_events.rows.length, 1 + 2 + 3);
assert.strictEqual(sheets.app_sessions.rows.length, 1 + 3);
console.log('all sync tests passed');
