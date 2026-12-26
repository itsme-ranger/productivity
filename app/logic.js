// Shared calculation, used by the app and (pasted as Logic.gs) by Apps Script.
// Everything is derived from one append-only event log.
var TZ_MS = 7 * 3600000; // Asia/Jakarta, no daylight saving
var DAY_MS = 86400000;
var HOUR_MS = 3600000;
var DEFAULT_WEIGHTS = [1, 1, 1, 1, 1, 1, 0.5]; // Mon..Sun
var DEFAULT_PAUSE_CFG = {
  enabled: true,
  targetCat: 'work',
  days: [0, 1, 2, 3, 4], // 0 = Mon .. 6 = Sun
  allDay: false,
  startMin: 540, // 09:00
  endMin: 1080, // 18:00
  defaultPauses: false
};

function dayIndex(ts) { return Math.floor((ts + TZ_MS) / DAY_MS); }
function dayStart(day) { return day * DAY_MS - TZ_MS; }
function weekday(day) { return (day + 3) % 7; } // 0 = Monday .. 6 = Sunday
function weekOf(ts) { var d = dayIndex(ts); return d - weekday(d); }
function weekLabel(week) { return new Date(week * DAY_MS).toISOString().slice(0, 10); }

function matches(cat, item) { return cat === item || cat.indexOf(item + '.') === 0; }

function replacePrefix(cat, from, to) {
  if (!cat || !from || !to) return cat;
  if (cat === from) return to;
  if (cat.indexOf(from + '.') === 0) return to + cat.slice(from.length);
  return cat;
}

function dedupe(arr) {
  var seen = {}, out = [];
  (arr || []).forEach(function (x) {
    if (!seen[x]) { seen[x] = true; out.push(x); }
  });
  return out;
}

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

function normalizePauseCfg(d) {
  d = d || {};
  var days = Array.isArray(d.days)
    ? dedupe(d.days.map(function (x) { return Math.floor(Number(x)); })
      .filter(function (x) { return isFinite(x) && x >= 0 && x <= 6; }))
      .sort(function (a, b) { return a - b; })
    : DEFAULT_PAUSE_CFG.days.slice();
  var allDay = !!d.allDay;
  var sMin = d.startMin != null && isFinite(Number(d.startMin))
    ? Math.max(0, Math.min(1439, Math.round(Number(d.startMin)))) : DEFAULT_PAUSE_CFG.startMin;
  var eMin = d.endMin != null && isFinite(Number(d.endMin))
    ? Math.max(1, Math.min(1440, Math.round(Number(d.endMin)))) : DEFAULT_PAUSE_CFG.endMin;
  if (!allDay && eMin <= sMin) { sMin = DEFAULT_PAUSE_CFG.startMin; eMin = DEFAULT_PAUSE_CFG.endMin; }
  return {
    enabled: d.enabled !== undefined ? !!d.enabled : true,
    targetCat: typeof d.targetCat === 'string' && d.targetCat.trim() ? d.targetCat.trim() : 'work',
    days: days,
    allDay: allDay,
    startMin: allDay ? 0 : sMin,
    endMin: allDay ? 1440 : eMin,
    defaultPauses: !!d.defaultPauses
  };
}

function pauseCfgFor(state, week) {
  var byWeek = (state && state.pauseByWeek) || {};
  var best = null;
  Object.keys(byWeek).forEach(function (w) {
    if (+w <= week && (best === null || +w > best)) best = +w;
  });
  return best !== null ? byWeek[best] : ((state && state.pauseCfg) || DEFAULT_PAUSE_CFG);
}

function orderedPaths(paths, catOrders) {
  var orders = catOrders || {};
  var set = {};
  (paths || []).forEach(function (p) { set[p] = true; });
  var byParent = {};
  Object.keys(set).forEach(function (p) {
    var idx = p.lastIndexOf('.');
    var parent = idx < 0 ? '' : p.slice(0, idx);
    // If parent is missing from the visible set, attach at root.
    if (parent && !set[parent]) parent = '';
    (byParent[parent] = byParent[parent] || []).push(p);
  });
  function cmp(a, b) {
    var oa = orders[a] != null && isFinite(orders[a]) ? orders[a] : 1e9;
    var ob = orders[b] != null && isFinite(orders[b]) ? orders[b] : 1e9;
    if (oa !== ob) return oa - ob;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  var out = [];
  function walk(parent) {
    var kids = (byParent[parent] || []).sort(cmp);
    kids.forEach(function (k) { out.push(k); walk(k); });
  }
  walk('');
  return out;
}

function remapWeekMap(map, from, to) {
  var out = {};
  var keys = Object.keys(map || {});
  // Preserve non-matching keys first, then overlay moved keys so moved data wins on collision.
  keys.forEach(function (k) {
    if (k.indexOf('combo:') === 0) {
      out[k] = Object.assign({}, map[k]);
      return;
    }
    if (!matches(k, from)) out[k] = Object.assign({}, out[k] || {}, map[k]);
  });
  keys.forEach(function (k) {
    if (k.indexOf('combo:') !== 0 && matches(k, from)) {
      var nk = replacePrefix(k, from, to);
      out[nk] = Object.assign({}, out[nk] || {}, map[k]);
    }
  });
  return out;
}

function targetEffectiveWeek(byWeek, week) {
  var best = null;
  Object.keys(byWeek || {}).forEach(function (w) {
    if (+w <= week && (best === null || +w > best)) best = +w;
  });
  return best;
}

function targetHistory(byWeek) {
  return Object.keys(byWeek || {})
    .map(Number)
    .filter(function (w) { return isFinite(w); })
    .sort(function (a, b) { return a - b; })
    .map(function (w) {
      var val = byWeek[w];
      return { week: w, label: weekLabel(w), hours: val == null ? 0 : Number(val) };
    });
}

function derive(events) {
  var sorted = sortEvents(events);
  var voided = {}, edits = {};
  sorted.forEach(function (e) {
    if (e.action === 'void' && e.data && e.data.ref) voided[e.data.ref] = true;
    if (e.action === 'edit' && e.data && e.data.ref) edits[e.data.ref] = e.data; // latest wins
  });

  var cats = {}, catOrders = {}, combos = {}, targets = {}, carries = {}, weights = {}, stopRules = {}, alarms = {};
  var pauseCfg = normalizePauseCfg(DEFAULT_PAUSE_CFG), pauseByWeek = {};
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
      var prev = cats[e.cat];
      cats[e.cat] = {
        path: e.cat,
        label: d.label != null ? String(d.label) : (prev ? prev.label : ''),
        archived: d.archived !== undefined ? !!d.archived : false,
        pausesWork: d.pausesWork !== undefined ? !!d.pausesWork : (prev ? prev.pausesWork : null),
        carry: e.cat.indexOf('.') >= 0 ? false : (d.carry !== undefined ? !!d.carry : false)
      };
    } else if (e.action === 'cat_order') {
      if (!d.orders || typeof d.orders !== 'object') return;
      Object.keys(d.orders).forEach(function (p) {
        var n = Number(d.orders[p]);
        if (isFinite(n)) catOrders[p] = n;
      });
    } else if (e.action === 'move_cat') {
      var from = d.from || '', to = d.to || '';
      if (!from || !to || from === to || matches(to, from)) {
        status[e.id] = 'ignored_invalid_move';
        return;
      }
      if (cats[to] && !cats[to].archived) {
        status[e.id] = 'ignored_target_exists';
        return;
      }
      sessions.forEach(function (s) {
        if (matches(s.cat, from)) s.cat = replacePrefix(s.cat, from, to);
      });
      var newRunning = {};
      Object.keys(running).forEach(function (rk) {
        var nrk = replacePrefix(rk, from, to);
        newRunning[nrk] = running[rk];
      });
      running = newRunning;

      var newCats = {};
      var movedKeys = {};
      Object.keys(cats).forEach(function (ck) {
        if (matches(ck, from)) {
          var nck = replacePrefix(ck, from, to);
          movedKeys[nck] = true;
          var oldC = cats[ck];
          newCats[nck] = {
            path: nck,
            label: ck === from && d.label != null ? String(d.label) : oldC.label,
            archived: oldC.archived,
            pausesWork: ck === from && d.pausesWork !== undefined ? !!d.pausesWork : oldC.pausesWork,
            carry: nck.indexOf('.') >= 0 ? false : (ck === from && d.carry !== undefined ? !!d.carry : oldC.carry)
          };
        }
      });
      Object.keys(cats).forEach(function (ck) {
        if (!matches(ck, from) && !movedKeys[ck]) newCats[ck] = cats[ck];
      });
      cats = newCats;

      var newOrders = {};
      var movedOrderKeys = {};
      Object.keys(catOrders).forEach(function (ok) {
        if (matches(ok, from)) {
          var nok = replacePrefix(ok, from, to);
          movedOrderKeys[nok] = true;
          newOrders[nok] = catOrders[ok];
        }
      });
      Object.keys(catOrders).forEach(function (ok) {
        if (!matches(ok, from) && !movedOrderKeys[ok]) newOrders[ok] = catOrders[ok];
      });
      catOrders = newOrders;

      targets = remapWeekMap(targets, from, to);
      carries = remapWeekMap(carries, from, to);

      Object.keys(combos).forEach(function (cid) {
        combos[cid].items = dedupe(combos[cid].items.map(function (it) { return replacePrefix(it, from, to); }));
      });
      Object.keys(stopRules).forEach(function (rid) {
        var sr = stopRules[rid];
        if (sr.cat && sr.cat !== '*') sr.cat = replacePrefix(sr.cat, from, to);
        sr.stopCats = dedupe(sr.stopCats.map(function (c) { return replacePrefix(c, from, to); }));
        sr.startCats = dedupe(sr.startCats.map(function (c) { return replacePrefix(c, from, to); }));
      });
      Object.keys(alarms).forEach(function (aid) {
        var al = alarms[aid];
        if (al.cat && al.cat !== '*') al.cat = replacePrefix(al.cat, from, to);
      });
      pauseCfg = Object.assign({}, pauseCfg, { targetCat: replacePrefix(pauseCfg.targetCat, from, to) });
      Object.keys(pauseByWeek).forEach(function (wk) {
        pauseByWeek[wk] = Object.assign({}, pauseByWeek[wk], {
          targetCat: replacePrefix(pauseByWeek[wk].targetCat, from, to)
        });
      });
    } else if (e.action === 'combo') {
      combos[d.id] = { id: d.id, name: d.name, items: d.items, archived: !!d.archived };
    } else if (e.action === 'target') {
      (targets[d.key] = targets[d.key] || {})[d.week] = d.hours;
    } else if (e.action === 'carry') {
      (carries[d.key] = carries[d.key] || {})[d.week] = d.hours;
    } else if (e.action === 'weights') {
      weights[d.week] = normalizeWeights(d.weights);
    } else if (e.action === 'pause_cfg') {
      var cfg = normalizePauseCfg(d);
      if (d.allHistory) {
        pauseCfg = cfg;
        pauseByWeek = {};
      } else if (d.week != null && isFinite(Number(d.week))) {
        pauseByWeek[Number(d.week)] = cfg;
      } else {
        pauseCfg = cfg;
      }
    } else if (e.action === 'stop_rule') {
      if (!d.id) return;
      stopRules[d.id] = {
        id: d.id,
        name: d.name || '',
        cat: d.cat || '*',
        stopCats: Array.isArray(d.stopCats) ? d.stopCats : [],
        startCats: Array.isArray(d.startCats) ? d.startCats : [],
        alarmId: d.alarmId || '',
        autoOnStop: !!d.autoOnStop,
        showButton: !!d.showButton,
        archived: !!d.archived
      };
    } else if (e.action === 'alarm') {
      if (!d.id) return;
      alarms[d.id] = {
        id: d.id,
        name: d.name || '',
        durationSec: Math.max(1, Math.round(Number(d.durationSec) || 60)),
        snoozeSec: Math.max(10, Math.round(Number(d.snoozeSec) || 300)),
        triggerOn: d.triggerOn === 'start' || d.triggerOn === 'stop' ? d.triggerOn : 'manual',
        cat: d.cat || '',
        sound: d.sound !== false,
        vibrate: d.vibrate !== false,
        archived: !!d.archived
      };
    }
  });

  sessions = sessions.filter(function (s) {
    var x = edits[s.id];
    if (!x) return true;
    if (x.deleted) return false;
    if (x.start != null) s.start = x.start;
    if (x.end !== undefined) s.end = x.end; // null clears end and reopens the session
    return true;
  });
  // prune ended/deleted sessions and restore any session reopened with end: null
  Object.keys(running).forEach(function (c) {
    if (running[c].end != null || sessions.indexOf(running[c]) < 0) delete running[c];
  });
  sessions.forEach(function (s) {
    if (!s.imported && s.end == null) {
      if (!running[s.cat] || s.start >= running[s.cat].start) running[s.cat] = s;
    }
  });

  return {
    sessions: sessions, running: running, status: status,
    cats: cats, catOrders: catOrders, combos: combos, targets: targets, carries: carries,
    weights: weights, stopRules: stopRules, alarms: alarms,
    pauseCfg: pauseCfg, pauseByWeek: pauseByWeek
  };
}

// Signed intervals: real sessions plus configurable automatic pause breaks.
// By default, a pausing side timer started Mon-Fri between 09:00 and 18:00 is subtracted from work.
function intervals(state, now) {
  var out = [], breaksByTarget = {};
  state.sessions.forEach(function (s) {
    var end = s.end == null ? Math.max(now, s.start) : s.end;
    out.push({ cat: s.cat, start: s.start, end: end, mult: s.mult });
    if (s.imported) return; // old history already contains its break rows
    var cfg = pauseCfgFor(state, weekOf(s.start));
    if (!cfg || !cfg.enabled || !cfg.targetCat || !cfg.days.length) return;
    if (matches(s.cat, cfg.targetCat)) return;
    var top = s.cat.split('.')[0];
    var ownCat = state.cats[s.cat];
    var topCat = state.cats[top];
    var shouldPause = ownCat && ownCat.pausesWork != null
      ? !!ownCat.pausesWork
      : (topCat && topCat.pausesWork != null ? !!topCat.pausesWork : !!cfg.defaultPauses);
    if (!shouldPause) return;
    var day = dayIndex(s.start);
    var wd = weekday(day);
    var minOfDay = (s.start - dayStart(day)) / 60000;
    if (cfg.days.indexOf(wd) >= 0 && (cfg.allDay || (minOfDay >= cfg.startMin && minOfDay < cfg.endMin))) {
      (breaksByTarget[cfg.targetCat] = breaksByTarget[cfg.targetCat] || []).push([s.start, end]);
    }
  });
  Object.keys(breaksByTarget).forEach(function (targetCat) {
    var breaks = breaksByTarget[targetCat].sort(function (a, b) { return a[0] - b[0]; });
    var merged = [];
    breaks.forEach(function (b) {
      var last = merged[merged.length - 1];
      if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
      else merged.push([b[0], b[1]]);
    });
    merged.forEach(function (b) {
      out.push({ cat: targetCat, start: b[0], end: b[1], mult: -1, auto: true });
    });
  });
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
  var best = targetEffectiveWeek(byWeek, week);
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
  var allKeys = Object.keys(state.targets);
  var catKeys = orderedPaths(allKeys.filter(function (k) { return k.indexOf('combo:') !== 0; }), state.catOrders);
  var comboKeys = allKeys.filter(function (k) { return k.indexOf('combo:') === 0; }).sort();
  catKeys.concat(comboKeys).forEach(function (key) {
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
    DEFAULT_PAUSE_CFG: DEFAULT_PAUSE_CFG, normalizePauseCfg: normalizePauseCfg, pauseCfgFor: pauseCfgFor,
    matches: matches, replacePrefix: replacePrefix, orderedPaths: orderedPaths,
    derive: derive, summarize: summarize, intervals: intervals,
    hoursIn: hoursIn, hoursInWeek: hoursInWeek,
    targetFor: targetFor, targetEffectiveWeek: targetEffectiveWeek, targetHistory: targetHistory,
    weightsFor: weightsFor, normalizeWeights: normalizeWeights,
    weekOf: weekOf, weekLabel: weekLabel, dayIndex: dayIndex, dayStart: dayStart, weekday: weekday
  };
}
