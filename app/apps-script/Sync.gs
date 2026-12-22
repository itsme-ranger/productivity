// Add to the existing Apps Script project together with Logic.gs (a paste of logic.js).
// The old doGet buttons keep working. New sheets: app_events, app_sessions, app_summary.
var APP_HEADER = ['id', 'ts', 'device', 'action', 'category', 'data', 'received', 'status'];
var ACTIONS = ['start', 'stop', 'void', 'edit', 'import', 'cat', 'combo', 'target', 'carry', 'weights', 'stop_rule'];
var LEGACY = {
  'work-records': 'work', 'cari-kerja': 'cari-kerja', 'biz': 'biz', 'sport': 'sport', 'bersih2': 'bersih2',
  'belanja-penting': 'belanja-penting', 'cari-kos': 'cari-kos', 'hp-storage': 'hp-storage',
  'productivity': 'productivity', 'baca': 'baca', 'killing-time': 'killing-time'
};

// Run once. Creates the secret key and prints it in the execution log.
function setupSync() {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SYNC_KEY')) props.setProperty('SYNC_KEY', Utilities.getUuid().replace(/-/g, ''));
  Logger.log('Secret key: ' + props.getProperty('SYNC_KEY'));
  appSheet_('app_events', APP_HEADER);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var body = JSON.parse(e.postData.contents);
    var key = PropertiesService.getScriptProperties().getProperty('SYNC_KEY');
    if (!key || body.key !== key) return reply_({ ok: false, error: 'wrong secret key' });
    lock.waitLock(30000);
    var added = append_(body.events || []);
    if (added) rebuild();
    var sheet = appSheet_('app_events', APP_HEADER);
    var total = sheet.getLastRow() - 1;
    var since = Math.max(0, Math.min(Number(body.since) || 0, total));
    var count = Math.min(5000, total - since);
    var out = count ? sheet.getRange(since + 2, 1, count, 6).getValues().map(toEvent_) : [];
    return reply_({ ok: true, events: out, cursor: since + count, more: since + count < total });
  } catch (err) {
    return reply_({ ok: false, error: String(err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function reply_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function appSheet_(name, header) {
  var ss = SpreadsheetApp.getActive();
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, header.length).setValues([header]);
    if (name === 'app_events') sh.getRange('A:F').setNumberFormat('@');
  }
  return sh;
}

function toEvent_(r) {
  return { id: String(r[0]), ts: Number(r[1]), device: String(r[2]), action: String(r[3]), cat: String(r[4]), data: JSON.parse(r[5] || '{}') };
}

// Skips ids already stored, so a retried sync never duplicates.
function append_(events) {
  if (!events.length) return 0;
  var sh = appSheet_('app_events', APP_HEADER);
  var n = sh.getLastRow() - 1;
  var seen = {};
  if (n > 0) sh.getRange(2, 1, n, 1).getValues().forEach(function (r) { seen[r[0]] = true; });
  // strip characters that would turn a cell into a formula
  var clean = function (v) { return String(v || '').replace(/^[=+\-@\s]+/, '').slice(0, 80); };
  var now = new Date();
  var rows = [];
  events.forEach(function (e) {
    var id = clean(e.id);
    if (!id || seen[id] || ACTIONS.indexOf(e.action) < 0 || !isFinite(e.ts)) return;
    seen[id] = true;
    rows.push([id, String(e.ts), clean(e.device), e.action, clean(e.cat), JSON.stringify(e.data || {}), now, '']);
  });
  if (rows.length) {
    var at = sh.getLastRow() + 1;
    sh.getRange(at, 1, rows.length, 6).setNumberFormat('@');
    sh.getRange(at, 1, rows.length, APP_HEADER.length).setValues(rows);
  }
  return rows.length;
}

function rebuild() {
  var sh = appSheet_('app_events', APP_HEADER);
  var n = sh.getLastRow() - 1;
  if (n < 1) return;
  var events = sh.getRange(2, 1, n, 6).getValues().map(toEvent_);
  var state = derive(events);
  sh.getRange(2, 8, n, 1).setValues(events.map(function (e) { return [state.status[e.id] || 'ok']; }));

  var now = Date.now();
  // Timestamps and float hours preserve full millisecond/second precision;
  // in Sheets, display any hours column as duration via =col/24 formatted as [h]:mm:ss.
  var sessions = intervals(state, now).map(function (v) {
    return [v.cat, v.cat.split('.')[0], new Date(v.start), new Date(v.end), (v.end - v.start) / HOUR_MS * v.mult,
      weekLabel(weekOf(v.start)), v.auto ? 'auto break' : ''];
  });
  write_('app_sessions', ['category', 'group', 'start', 'end', 'hours', 'week', 'flag'], sessions);

  var summary = [];
  for (var back = 11; back >= 0; back--) {
    var s = summarize(state, now, weekOf(now) - back * 7);
    s.rows.forEach(function (r) {
      summary.push([
        weekLabel(s.week), r.name, r.kind, r.target, r.carry, r.done, r.left,
        r.perDay === null ? '' : r.perDay,
        s.daysLeft, s.weightLeft, s.weekWeight,
        r.basePerUnit === null ? '' : r.basePerUnit,
        r.startPacePerUnit === null ? '' : r.startPacePerUnit,
        r.todayTarget === null ? '' : r.todayTarget,
        r.doneToday,
        r.todayLeft === null ? '' : r.todayLeft,
        r.priorVariance
      ]);
    });
  }
  write_('app_summary', [
    'week', 'item', 'kind', 'target_h', 'carry_h', 'done_h', 'left_h', 'per_day_h',
    'days_left', 'weight_left', 'week_weight', 'base_day_h', 'start_pace_h',
    'today_target_h', 'done_today_h', 'today_left_h', 'prior_var_h'
  ], summary);
}

function write_(name, header, rows) {
  var sh = appSheet_(name, header);
  sh.clearContents();
  sh.getRange(1, 1, 1, header.length).setValues([header]);
  if (rows.length) sh.getRange(2, 1, rows.length, header.length).setValues(rows);
}

// Run once to copy old history. Old sheets are only read. Safe to run again.
function importHistory() {
  var ss = SpreadsheetApp.getActive();
  var events = [];
  Object.keys(LEGACY).forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return;
    var cat = LEGACY[name];
    events.push({ id: 'cat-' + cat, ts: 1, device: 'import', action: 'cat', cat: cat,
      data: { pausesWork: cat !== 'work', carry: cat === 'work' || cat === 'cari-kerja' } });
    sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().forEach(function (r, i) {
      if (!(r[0] instanceof Date) || !(r[1] instanceof Date) || r[1] < r[0]) return;
      events.push({ id: 'imp-' + name + '-' + (i + 2), ts: r[0].getTime(), device: 'import', action: 'import', cat: cat,
        data: { start: r[0].getTime(), end: r[1].getTime(), mult: r[2] === -1 ? -1 : 1 } });
    });
  });
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  Logger.log('Imported ' + append_(events) + ' events');
  rebuild();
  lock.releaseLock();
}
