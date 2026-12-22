// Shared calculation, used by the app and (pasted as Logic.gs) by Apps Script.
// Everything is derived from one append-only event log.
var TZ_MS = 7 * 3600000; // Asia/Jakarta, no daylight saving
var DAY_MS = 86400000;
var HOUR_MS = 3600000;
var DEFAULT_WEIGHTS = [1, 1, 1, 1, 1, 1, 0.5]; // Mon..Sun

function dayIndex(ts) { return Math.floor((ts + TZ_MS) / DAY_MS); }
function dayStart(day) { return day * DAY_MS - TZ_MS; }
function weekday(day) { return (day + 3) % 7; } // 0 = Monday .. 6 = Sunday
function weekOf(ts) { var d = dayIndex(ts); return d - weekday(d); }
function weekLabel(week) { return new Date(week * DAY_MS).toISOString().slice(0, 10); }

function matches(cat, item) { return cat === item || cat.indexOf(item + '.') === 0; }

function sortEvents(events) {
  return events.slice().sort(function (a, b) {
    return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

function normalizeWeights(w) {
  if (!Array.isArray(w) || w.length !== 7) return DEFAULT_WEIGHTS.slice();
  var out = w.map(function (x) {
    var n = Number(x);
    return isFinite(n) && n >= 0 ? n : 0;
  });
  var sum = out.reduce(function (a, b) { return a + b; }, 0);
  return sum > 0 ? out : DEFAULT_WEIGHTS.slice();
}

// Day weights repeat every week until changed. Defaults to Mon-Sat = 1, Sun = 0.5.
function weightsFor(byWeek, week) {
  var best = null;
  Object.keys(byWeek || {}).forEach(function (w) {
    if (+w <= week && (best === null || +w > best)) best = +w;
  });
  return best === null ? DEFAULT_WEIGHTS.slice() : normalizeWeights(byWeek[best]);
}

function sumWeights(weights, fromIdx, toIdx) {
  var s = 0;
  for (var i = fromIdx; i <= toIdx; i++) s += weights[i] || 0;
  return s;
}

function derive(events) {
  var sorted = sortEvents(events);
  var voided = {}, edits = {};
  sorted.forEach(function (e) {
    if (e.action === 'void') voided[e.data.ref] = true;
    if (e.action === 'edit') edits[e.data.ref] = e.data; // latest wins
  });

  var cats = {}, combos = {}, targets = {}, carries = {}, weights = {}, stopRules = {};
  var running = {}, sessions = [], status = {};

  sorted.forEach(function (e) {
    var d = e.data || {};
    if (voided[e.id]) { status[e.id] = 'undone'; return; }
    status[e.id] = 'ok';
    if (e.action === 'start') {
      if (running[e.cat]) { status[e.id] = 'ignored_already_running'; return; }
      running[e.cat] = { id: e.id, cat: e.cat, start: e.ts, end: null, mult: 1, device: e.device };
      sessions.push(running[e.cat]);
    } else if (e.action === 'stop') {
      if (!running[e.cat]) { status[e.id] = 'ignored_not_running'; return; }
      running[e.cat].end = e.ts;
      delete running[e.cat];
    } else if (e.action === 'import') {
      sessions.push({ id: e.id, cat: e.cat, start: d.start, end: d.end, mult: d.mult, device: e.device, imported: true });
    } else if (e.action === 'cat') {
      cats[e.cat] = { path: e.cat, label: d.label || '', archived: !!d.archived, pausesWork: !!d.pausesWork, carry: !!d.carry };
    } else if (e.action === 'combo') {
      combos[d.id] = { id: d.id, name: d.name, items: d.items, archived: !!d.archived };
    } else if (e.action === 'target') {
      (targets[d.key] = targets[d.key] || {})[d.week] = d.hours;
    } else if (e.action === 'carry') {
      (carries[d.key] = carries[d.key] || {})[d.week] = d.hours;
    } else if (e.action === 'weights') {
      weights[d.week] = normalizeWeights(d.weights);
    } else if (e.action === 'stop_rule') {
      if (!d.id) return;
      stopRules[d.id] = {
        id: d.id,
        name: d.name || '',
        cat: d.cat || '*',
        stopCats: Array.isArray(d.stopCats) ? d.stopCats : [],
        startCats: Array.isArray(d.startCats) ? d.startCats : [],
        autoOnStop: !!d.autoOnStop,
        showButton: !!d.showButton,
        archived: !!d.archived
      };
    }
  });

  sessions = sessions.filter(function (s) {
    var x = edits[s.id];
    if (!x) return true;
    if (x.deleted) return false;
    if (x.start != null) s.start = x.start;
    if (x.end != null) s.end = x.end;
    return true;
  });
  // an edit that gave a running timer an end time also stops it
  Object.keys(running).forEach(function (c) {
    if (running[c].end != null || sessions.indexOf(running[c]) < 0) delete running[c];
  });

  return {
    sessions: sessions, running: running, status: status,
    cats: cats, combos: combos, targets: targets, carries: carries,
    weights: weights, stopRules: stopRules
  };
}

// Signed intervals: real sessions plus the automatic work break.
// A side timer started on a weekday between 09:00 and 18:00 is subtracted from work.
function intervals(state, now) {
  var out = [], breaks = [];
  state.sessions.forEach(function (s) {
    var end = s.end == null ? Math.max(now, s.start) : s.end;
    out.push({ cat: s.cat, start: s.start, end: end, mult: s.mult });
    if (s.imported) return; // old history already contains its break rows
    var top = s.cat.split('.')[0];
    var cat = state.cats[s.cat] || state.cats[top];
    if (top === 'work' || !cat || !cat.pausesWork) return;
    var day = dayIndex(s.start);
    var hour = Math.floor((s.start - dayStart(day)) / HOUR_MS);
    if (weekday(day) < 5 && hour >= 9 && hour < 18) breaks.push([s.start, end]);
  });
  breaks.sort(function (a, b) { return a[0] - b[0]; });
  var merged = [];
  breaks.forEach(function (b) {
    var last = merged[merged.length - 1];
    if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
    else merged.push([b[0], b[1]]);
  });
  merged.forEach(function (b) { out.push({ cat: 'work', start: b[0], end: b[1], mult: -1, auto: true }); });
  return out;
}

// Hours of the given items inside [from, to). A session counts once even if several items match.
function hoursIn(ivs, items, from, to) {
  var ms = 0;
  ivs.forEach(function (v) {
    var overlap = Math.min(v.end, to) - Math.max(v.start, from);
    if (overlap <= 0) return;
    if (items.some(function (i) { return matches(v.cat, i); })) ms += overlap * v.mult;
  });
  return ms / HOUR_MS;
}

function hoursInWeek(ivs, items, week) {
  return hoursIn(ivs, items, dayStart(week), dayStart(week + 7));
}

// A target repeats every week until changed. null or 0 removes it.
function targetFor(byWeek, week) {
  var best = null;
  Object.keys(byWeek || {}).forEach(function (w) {
    if (+w <= week && (best === null || +w > best)) best = +w;
  });
  return best === null ? null : byWeek[best] || null;
}

function keyInfo(state, key) {
  if (key.indexOf('combo:') === 0) {
    var c = state.combos[key.slice(6)];
    return c && !c.archived ? { name: c.name, items: c.items, kind: 'combo' } : null;
  }
  var cat = state.cats[key];
  if (cat && cat.archived) return null;
  return { name: key, items: [key], kind: key.indexOf('.') < 0 ? 'category' : 'subcategory' };
}

// Unfinished hours brought into `week`. Top-level categories only.
function carryInto(state, ivs, key, week) {
  var overrides = state.carries[key] || {};
  var cat = state.cats[key];
  var weeks = Object.keys(state.targets[key] || {}).map(Number).concat(Object.keys(overrides).map(Number));
  if (key.indexOf('.') >= 0 || key.indexOf('combo:') === 0 || !weeks.length) return 0;
  var carry = 0;
  for (var w = Math.min.apply(null, weeks); w <= week; w += 7) {
    if (overrides[w] != null) carry = overrides[w];
    else if (!cat || !cat.carry) carry = 0;
    if (w === week) return carry;
    var target = targetFor(state.targets[key], w);
    carry = target == null ? 0 : Math.max(0, target + carry - hoursInWeek(ivs, [key], w));
  }
  return 0;
}

function summarize(state, now, week, precomputedIvs, carryCache) {
  var ivs = precomputedIvs || intervals(state, now);
  var thisWeek = weekOf(now);
  if (week == null) week = thisWeek;
  var todayDay = dayIndex(now);
  var todayWd = weekday(todayDay);
  var weights = weightsFor(state.weights, week);
  var weekWeight = sumWeights(weights, 0, 6);

  var daysLeft = week === thisWeek ? 7 - todayWd : week > thisWeek ? 7 : 0;
  var weightLeft = week === thisWeek ? sumWeights(weights, todayWd, 6) : week > thisWeek ? weekWeight : 0;
  var weightAfterToday = week === thisWeek ? (todayWd < 6 ? sumWeights(weights, todayWd + 1, 6) : 0) : week > thisWeek ? weekWeight : 0;
  var weightBeforeToday = week === thisWeek ? (todayWd > 0 ? sumWeights(weights, 0, todayWd - 1) : 0) : week < thisWeek ? weekWeight : 0;
  var weightThroughToday = week === thisWeek ? sumWeights(weights, 0, todayWd) : weekWeight;
  var todayWeight = week === thisWeek ? weights[todayWd] : null;
  var weekStartMs = dayStart(week);
  var todayStartMs = dayStart(todayDay);

  var rows = [];
  Object.keys(state.targets).sort().forEach(function (key) {
    var info = keyInfo(state, key);
    var target = targetFor(state.targets[key], week);
    if (!info || target == null) return;
    var carry = carryCache && carryCache[key] != null ? carryCache[key] : carryInto(state, ivs, key, week);
    var totalTarget = target + carry;
    var done = hoursInWeek(ivs, info.items, week);
    var left = Math.max(0, totalTarget - done);
    var basePerUnit = weekWeight > 0 ? totalTarget / weekWeight : null;
    var baseToday = todayWeight != null && basePerUnit != null ? basePerUnit * todayWeight : null;

    var doneBeforeToday = week === thisWeek
      ? (todayWd > 0 ? hoursIn(ivs, info.items, weekStartMs, todayStartMs) : 0)
      : week < thisWeek ? done : 0;
    var doneToday = week === thisWeek
      ? hoursIn(ivs, info.items, todayStartMs, todayStartMs + DAY_MS)
      : 0;
    var expectedBeforeToday = basePerUnit != null ? basePerUnit * weightBeforeToday : 0;
    var priorVariance = doneBeforeToday - expectedBeforeToday;
    var scheduleVariance = basePerUnit != null ? done - basePerUnit * weightThroughToday : 0;
    var startLeft = Math.max(0, totalTarget - doneBeforeToday);
    var startPacePerUnit = weightLeft > 0 ? startLeft / weightLeft : null;
    var todayTarget = todayWeight === 0 ? 0 : (todayWeight != null && startPacePerUnit != null ? startPacePerUnit * todayWeight : null);
    var todayLeft = todayTarget != null ? Math.max(0, todayTarget - doneToday) : null;
    var perDay = weightLeft > 0 ? left / weightLeft : null;
    var nextPacePerUnit = weightAfterToday > 0 ? left / weightAfterToday : null;

    var byDay = [];
    for (var i = 0; i < 7; i++) {
      var dId = week + i;
      var dFrom = dayStart(dId);
      var dActual = hoursIn(ivs, info.items, dFrom, dFrom + DAY_MS);
      var dPlan = basePerUnit != null ? basePerUnit * weights[i] : null;
      byDay.push({
        day: dId, wd: i, weight: weights[i],
        planned: dPlan, actual: dActual,
        diff: dPlan != null ? dActual - dPlan : null,
        isToday: week === thisWeek && i === todayWd,
        isPast: dId < todayDay
      });
    }

    rows.push({
      key: key, name: info.name, kind: info.kind, items: info.items,
      target: target, carry: carry, done: done, left: left,
      startLeft: startLeft,
      basePerUnit: basePerUnit, baseToday: baseToday,
      doneBeforeToday: doneBeforeToday, doneToday: doneToday,
      expectedBeforeToday: expectedBeforeToday,
      priorVariance: priorVariance, scheduleVariance: scheduleVariance,
      startPacePerUnit: startPacePerUnit,
      todayTarget: todayTarget, todayLeft: todayLeft,
      perDay: perDay, nextPacePerUnit: nextPacePerUnit,
      byDay: byDay
    });
  });

  // only category targets are added up, so no hour is owed twice
  var total = {
    target: 0, carry: 0, done: 0, left: 0, startLeft: 0,
    doneBeforeToday: 0, doneToday: 0, todayTarget: 0, todayLeft: 0
  };
  var totalByDay = [0, 1, 2, 3, 4, 5, 6].map(function (i) {
    var dId = week + i;
    return {
      day: dId, wd: i, weight: weights[i],
      planned: null, actual: 0, diff: null,
      isToday: week === thisWeek && i === todayWd,
      isPast: dId < todayDay
    };
  });
  rows.filter(function (r) { return r.kind === 'category'; }).forEach(function (r) {
    total.target += r.target;
    total.carry += r.carry;
    total.done += r.done;
    total.left += r.left;
    total.startLeft += r.startLeft;
    total.doneBeforeToday += r.doneBeforeToday;
    total.doneToday += r.doneToday;
    if (r.todayTarget != null) total.todayTarget += r.todayTarget;
    if (r.todayLeft != null) total.todayLeft += r.todayLeft;
    for (var i = 0; i < 7; i++) totalByDay[i].actual += r.byDay[i].actual;
  });

  var totalGoal = total.target + total.carry;
  total.basePerUnit = weekWeight > 0 ? totalGoal / weekWeight : null;
  total.baseToday = todayWeight != null && total.basePerUnit != null ? total.basePerUnit * todayWeight : null;
  total.expectedBeforeToday = total.basePerUnit != null ? total.basePerUnit * weightBeforeToday : 0;
  total.priorVariance = total.doneBeforeToday - total.expectedBeforeToday;
  total.scheduleVariance = total.basePerUnit != null ? total.done - total.basePerUnit * weightThroughToday : 0;
  total.startPacePerUnit = weightLeft > 0 ? total.startLeft / weightLeft : null;
  total.todayTarget = todayWeight != null ? total.todayTarget : null;
  total.todayLeft = todayWeight != null ? total.todayLeft : null;
  total.perDay = weightLeft > 0 ? total.left / weightLeft : null;
  total.nextPacePerUnit = weightAfterToday > 0 ? total.left / weightAfterToday : null;
  for (var j = 0; j < 7; j++) {
    totalByDay[j].planned = total.basePerUnit != null ? total.basePerUnit * weights[j] : null;
    totalByDay[j].diff = totalByDay[j].planned != null ? totalByDay[j].actual - totalByDay[j].planned : null;
  }
  total.byDay = totalByDay;

  return {
    week: week,
    isThisWeek: week === thisWeek,
    isPast: week < thisWeek,
    isFuture: week > thisWeek,
    daysLeft: daysLeft,
    weights: weights,
    weekWeight: weekWeight,
    weightLeft: weightLeft,
    weightAfterToday: weightAfterToday,
    weightBeforeToday: weightBeforeToday,
    weightThroughToday: weightThroughToday,
    todayWeight: todayWeight,
    rows: rows,
    total: total,
    intervals: ivs
  };
}

if (typeof module !== 'undefined') {
  module.exports = {
    DEFAULT_WEIGHTS: DEFAULT_WEIGHTS,
    derive: derive, summarize: summarize, intervals: intervals,
    hoursIn: hoursIn, hoursInWeek: hoursInWeek,
    targetFor: targetFor, weightsFor: weightsFor, normalizeWeights: normalizeWeights,
    weekOf: weekOf, weekLabel: weekLabel, dayIndex: dayIndex, dayStart: dayStart, weekday: weekday
  };
}
