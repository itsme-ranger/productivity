'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const conf = (k, v) => v === undefined ? localStorage.getItem(k) || '' : localStorage.setItem(k, v);
const DEFAULTS = ['work', 'cari-kerja', 'biz', 'sport', 'bersih2', 'belanja-penting', 'cari-kos', 'hp-storage', 'productivity', 'baca', 'killing-time'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SEC_EPS = 0.5 / 3600; // half-second tolerance matching seconds display rounding

let db, events = [], state, tab = 'Home', weekShift = 0, syncError = '', syncing = false;
let openDetails = new Set();
let summaryCache = null; // { week, day, carryCache, weekSessions, weekTrend }

// ---------- storage ----------
const idb = req => new Promise((ok, fail) => { req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error); });
async function openDb() {
  const r = indexedDB.open('tracker', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('events', { keyPath: 'id' });
  db = await idb(r);
  events = await idb(db.transaction('events').objectStore('events').getAll());
}
function save(list) {
  return new Promise((ok, fail) => {
    const t = db.transaction('events', 'readwrite');
    list.forEach(e => t.objectStore('events').put(e));
    t.oncomplete = ok; t.onerror = () => fail(t.error);
  });
}
async function record(action, cat, data, opts) {
  const last = events.reduce((m, e) => Math.max(m, e.ts), 0);
  const e = { id: newId(), ts: Math.max(Date.now(), last > Date.now() + 60000 ? 0 : last + 1),
    device: conf('device') || 'device', action, cat: cat || '', data: data || {}, pending: 1 };
  await save([e]);
  events.push(e);
  if (!opts || !opts.batch) {
    refresh();
    sync();
  }
  return e;
}

// ---------- sync ----------
async function sync() {
  if (syncing || !conf('url') || !navigator.onLine) return paintSync();
  syncing = true; syncError = ''; paintSync();
  try {
    let more = true;
    while (more) {
      const batch = events.filter(e => e.pending).slice(0, 500);
      const res = await fetch(conf('url'), { method: 'POST', headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ key: conf('key'), since: +conf('cursor') || 0,
          events: batch.map(({ pending, ...e }) => e) }) });
      const out = await res.json();
      if (!out.ok) throw new Error(out.error || 'server refused');
      const byId = new Map(events.map(e => [e.id, e]));
      batch.forEach(e => { delete e.pending; });
      out.events.forEach(e => byId.set(e.id, e));
      events = [...byId.values()];
      await save(batch.concat(out.events));
      conf('cursor', out.cursor);
      more = out.more || events.some(e => e.pending);
    }
    conf('lastSync', Date.now());
    refresh();
  } catch (err) { syncError = err.message; }
  syncing = false; paintSync();
}
function paintSync() {
  const n = events.filter(e => e.pending).length, b = $('#sync');
  const t = +conf('lastSync');
  let text, cls = '';
  if (!conf('url')) { text = `● Saved on this device only (${n} events). Set up sync in Settings.`; cls = 'warn'; }
  else if (!navigator.onLine) { text = `● Offline · ${n} waiting`; cls = 'warn'; }
  else if (syncing) text = `● Syncing… ${n}`;
  else if (syncError) { text = `● Sync failed: ${syncError} · tap to retry`; cls = 'bad'; }
  else if (n) { text = `● ${n} waiting · tap to sync`; cls = 'warn'; }
  else text = t ? `● Synced · ${clock(t)}` : '● Not synced yet · tap to sync';
  b.textContent = text; b.className = cls;
}

// ---------- helpers ----------
const clock = ts => new Date(ts + TZ_MS).toISOString().slice(11, 19);
const dateOf = ts => new Date(ts + TZ_MS).toISOString().slice(0, 10);
const inputTime = ts => new Date(ts + TZ_MS).toISOString().slice(0, 19);
const fmtW = w => Number(Number(w).toFixed(2)).toString();
const hours = h => {
  if (h == null || !isFinite(h)) return '—';
  const totalSec = Math.round(Math.abs(h) * 3600);
  if (totalSec === 0) return '0h 00m 00s';
  const neg = h < 0;
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return (neg ? '-' : '') + hh + 'h ' + String(mm).padStart(2, '0') + 'm ' + String(ss).padStart(2, '0') + 's';
};
const signedHours = h => {
  if (h == null || !isFinite(h)) return '—';
  const totalSec = Math.round(Math.abs(h) * 3600);
  if (totalSec === 0) return '0h 00m 00s';
  return (h > 0 ? '+' : '') + hours(h);
};
const elapsed = ms => [ms / 3600000, ms / 60000 % 60, ms / 1000 % 60].map(x => String(Math.floor(x)).padStart(2, '0')).join(':');
const name = path => path.split('.').map((p, i, a) => (state.cats[a.slice(0, i + 1).join('.')] || {}).label || p).join(' › ');
const liveCats = () => Object.values(state.cats).filter(c => !c.archived &&
  !(c.path.includes('.') && (state.cats[c.path.split('.')[0]] || {}).archived)).map(c => c.path).sort();
const keyName = key => key.startsWith('combo:') ? (state.combos[key.slice(6)] || {}).name || key : name(key);
const options = (list, label) => list.map(v => `<option value="${esc(v)}">${esc(label ? label(v) : v)}</option>`).join('');
const liveStopRules = () => Object.values(state.stopRules || {}).filter(r => !r.archived);
const rulesForStop = cat => liveStopRules().filter(r => r.autoOnStop && r.cat === cat);
const ruleSummary = r => {
  const parts = [];
  if (r.stopCats.length) parts.push('■ ' + r.stopCats.map(name).join(', '));
  if (r.startCats.length) parts.push('▶ ' + r.startCats.map(name).join(', '));
  return parts.join(' · ') || 'no actions';
};
const weightsSummary = w => {
  const monSatSame = w.slice(0, 6).every(x => Math.abs(x - w[0]) < 1e-6);
  if (monSatSame) return `Mon–Sat ${fmtW(w[0])} · Sun ${fmtW(w[6])}`;
  return DAYS.map((d, i) => `${d} ${fmtW(w[i])}`).join(' · ');
};

let toastTimer;
function toast(text, label, act) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>` + (label ? `<button>${esc(label)}</button>` : '');
  if (label) t.querySelector('button').onclick = () => { t.hidden = true; act(); };
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

async function undoBatch(ids) {
  for (const id of ids) await record('void', '', { ref: id }, { batch: true });
  refresh(); sync();
  toast('Undone.');
}

async function tap(action, cat) {
  const e = await record(action, cat);
  const s = state.status[e.id];
  const undo = () => record('void', '', { ref: e.id });
  if (s === 'ignored_already_running') toast(`⚠ ${name(cat)} is already running. Tap recorded anyway.`);
  else if (s === 'ignored_not_running') toast(`⚠ Nothing to stop. Tap recorded anyway.`, 'Start it', () => tap('start', cat));
  else toast(`${action === 'start' ? '▶' : '■'} ${name(cat)} ${action === 'start' ? 'started' : 'stopped'}`, 'Undo', undo);
}

// Run stop + configured auto-triggered stop/start timers without cascading loops.
async function stopWithRules(cat, explicitRules) {
  const matched = explicitRules || rulesForStop(cat);
  if (!matched.length) return tap('stop', cat);

  const created = [];
  const msgs = [];
  const notes = [];
  const live = new Set(liveCats());

  if (cat === '*') {
    const runningNow = Object.keys(state.running);
    const stopSet = [...new Set(runningNow.concat(...matched.map(r => r.stopCats)))];
    for (const c of stopSet) {
      if (!state.running[c]) continue;
      const e = await record('stop', c, { triggerRule: matched[0].id }, { batch: true });
      created.push(e.id);
      msgs.push(`■ ${name(c)}`);
    }
    if (!created.length) notes.push('nothing running');
  } else {
    const primary = await record('stop', cat, null, { batch: true });
    created.push(primary.id);
    refresh();
    if (state.status[primary.id] === 'ignored_not_running') {
      sync();
      toast(`⚠ Nothing to stop. Tap recorded anyway.`, 'Start it', () => tap('start', cat));
      return;
    }
    msgs.push(`■ ${name(cat)}`);
    const extraStops = [...new Set([].concat(...matched.map(r => r.stopCats)))].filter(c => c !== cat);
    for (const c of extraStops) {
      state = derive(events);
      if (!state.running[c]) { notes.push(`${name(c)} not running`); continue; }
      const e = await record('stop', c, { triggeredBy: primary.id }, { batch: true });
      created.push(e.id);
      msgs.push(`■ ${name(c)}`);
    }
  }

  const startSet = [...new Set([].concat(...matched.map(r => r.startCats)))];
  for (const c of startSet) {
    state = derive(events);
    if (!live.has(c)) { notes.push(`${name(c)} archived`); continue; }
    if (state.running[c]) { notes.push(`${name(c)} already running`); continue; }
    const e = await record('start', c, { triggeredBy: created[0] || matched[0].id }, { batch: true });
    created.push(e.id);
    msgs.push(`▶ ${name(c)}`);
  }

  refresh(); sync();
  const label = msgs.join(' · ') + (notes.length ? ` (${notes.join(', ')})` : '');
  if (created.length) toast(label, 'Undo', () => undoBatch(created));
  else toast(label || 'No timers changed.');
}

// ---------- live summary helpers ----------
function buildSummaryCache(now, week) {
  const full = summarize(state, now, week);
  const carryCache = {};
  full.rows.forEach(r => { carryCache[r.key] = r.carry; });
  const wStart = dayStart(week), wEnd = dayStart(week + 7);
  const weekSessions = state.sessions.filter(s => s.end == null || (s.end > wStart && s.start < wEnd));
  const liveState = Object.assign({}, state, { sessions: weekSessions });
  const day = dayIndex(now);
  summaryCache = { week, day, carryCache, liveState, full };
  return full;
}

function paceDeltaText(pace, base) {
  if (pace == null || base == null) return { text: '', cls: 'mute' };
  const diff = pace - base;
  if (diff > SEC_EPS) return { text: `+${hours(diff)}/day-eq vs plan (catch up)`, cls: 'warnText' };
  if (diff < -SEC_EPS) return { text: `${hours(diff)}/day-eq vs plan (ahead)`, cls: 'okText' };
  return { text: 'on plan', cls: 'okText' };
}

function priorVarText(v) {
  if (v < -SEC_EPS) return { text: `Behind by ${hours(Math.abs(v))} entering today`, cls: 'badText' };
  if (v > SEC_EPS) return { text: `Ahead by ${hours(v)} entering today`, cls: 'okText' };
  return { text: 'On schedule entering today', cls: 'okText' };
}

function renderSummaryMetrics(r, s) {
  const totalGoal = r.target + r.carry;
  const pct = Math.min(100, r.done / (totalGoal || 1) * 100);
  const p = s.isThisWeek ? paceDeltaText(r.startPacePerUnit, r.basePerUnit) : null;
  const pv = s.isThisWeek && s.weightBeforeToday > 0 ? priorVarText(r.priorVariance) : null;
  const k = esc(r.key || '__total__');
  const todayBlock = s.isThisWeek ? `
    <div class="stat">
      <span class="mute">Plan: </span><span class="num">${hours(r.basePerUnit)}/eq</span>${s.todayWeight != null ? ` <span class="mute">(today ${fmtW(s.todayWeight)}× = ${hours(r.baseToday)})</span>` : ''}
    </div>
    ${pv ? `<div class="stat ${pv.cls}" data-live="${k}:prior">${pv.text}</div>` : ''}
    <div class="stat">
      <span class="mute">Need from today: </span><b class="num" data-live="${k}:sp">${hours(r.startPacePerUnit)}/eq</b>
      ${p ? `<span class="${p.cls}" data-live="${k}:spd"> · ${p.text}</span>` : ''}
    </div>
    <div class="stat">
      <span class="mute">Today: </span><span class="num" data-live="${k}:tdone">${hours(r.doneToday)}</span> / <span class="num" data-live="${k}:ttgt">${hours(r.todayTarget)}</span>
      <span class="num" data-live="${k}:tleft">${s.todayWeight === 0 ? ' (rest day)' : r.todayLeft > SEC_EPS ? ` · <b>${hours(r.todayLeft)}</b> left today` : ' · <b class="okText">done today</b>'}</span>
    </div>
    ${s.weightAfterToday > 0 ? `<div class="stat mute">If you stop now (after today, ${fmtW(s.weightAfterToday)} eq): <span class="num" data-live="${k}:next">${hours(r.nextPacePerUnit)}/eq</span></div>` : ''}
  ` : s.isFuture ? `
    <div class="stat mute">Plan: <span class="num">${hours(r.basePerUnit)}/eq</span> over ${s.daysLeft} days (${fmtW(s.weightLeft)} eq)</div>
  ` : `
    <div class="stat ${r.left > SEC_EPS ? 'badText' : 'okText'}">${r.left > SEC_EPS ? `Short by ${hours(r.left)}` : 'Target met'} <span class="mute">(plan was ${hours(r.basePerUnit)}/eq)</span></div>
  `;
  return { pct, totalGoal, todayBlock };
}

function dayTable(r, key) {
  const id = `day-${key}`;
  const isOpen = openDetails.has(id) ? ' open' : '';
  const rowsHtml = r.byDay.map(d => {
    const cls = d.isToday ? ' class="today-row"' : '';
    const dCls = d.diff == null ? 'mute' : d.diff < -SEC_EPS && (d.isPast || d.isToday) ? 'badText' : d.diff >= -SEC_EPS && d.actual > 0 ? 'okText' : 'mute';
    return `<tr${cls}>
      <td>${DAYS[d.wd]}${d.isToday ? ' •' : ''}</td>
      <td class="num">${fmtW(d.weight)}</td>
      <td class="num">${hours(d.planned)}</td>
      <td class="num" data-live="${esc(key)}:d${d.wd}a">${hours(d.actual)}</td>
      <td class="num ${dCls}" data-live="${esc(key)}:d${d.wd}f">${signedHours(d.diff)}</td>
    </tr>`;
  }).join('');
  return `<details data-detail="${esc(id)}"${isOpen}><summary>Daily breakdown (Mon–Sun)</summary>
    <table class="day-table"><thead><tr><th>Day</th><th>Wt</th><th>Plan</th><th>Actual</th><th>Diff</th></tr></thead>
    <tbody>${rowsHtml}</tbody></table></details>`;
}

// ---------- screens ----------
const screens = {
  Home() {
    const rules = liveStopRules();
    const runningList = Object.values(state.running);
    const running = runningList.map(r => {
      const auto = rulesForStop(r.cat);
      const quickBtns = rules.filter(x => !x.autoOnStop && x.showButton && x.cat === r.cat);
      const hint = auto.length ? `<div class="mute">On stop: ${esc(auto.map(ruleSummary).join(' · '))}</div>` : '';
      const stopBtns = auto.length
        ? `<button class="primary" data-do="stop" data-cat="${esc(r.cat)}">Stop &amp; trigger</button>
           <button class="small" data-do="stopOnly" data-cat="${esc(r.cat)}">Stop only</button>`
        : `<button class="primary" data-do="stop" data-cat="${esc(r.cat)}">Stop</button>`;
      const extraBtns = quickBtns.map(q =>
        `<button class="small" data-do="runRule" data-id="${esc(q.id)}">${esc(q.name || 'Stop → ' + ruleSummary(q))}</button>`
      ).join('');
      return `<div class="card">
        <div class="row">
          <div><b>${esc(name(r.cat))}</b><div class="mute">since ${clock(r.start)} · ${esc(r.device)}</div>${hint}</div>
          <span class="clock num" data-since="${r.start}">${elapsed(Date.now() - r.start)}</span>
        </div>
        <div class="btn-row">${stopBtns}${extraBtns}</div>
      </div>`;
    }).join('');
    const stopAllBtns = runningList.length ? rules.filter(x => x.cat === '*' && x.showButton).map(q =>
      `<button class="small" data-do="runRule" data-id="${esc(q.id)}">${esc(q.name || 'Stop all · ' + ruleSummary(q))}</button>`
    ).join('') : '';

    const all = liveCats(), tops = [...new Set(all.map(c => c.split('.')[0]))];
    const buttons = tops.map(c => `<button data-do="pick" data-cat="${esc(c)}">${esc(name(c))}${all.some(x => x.startsWith(c + '.')) ? ' ▸' : ''}</button>`).join('');
    const recent = [...new Set(state.sessions.filter(s => !s.imported && s.cat.includes('.') && all.includes(s.cat))
      .sort((a, b) => b.start - a.start).map(s => s.cat))].slice(0, 4);
    const today = dateOf(Date.now());
    const log = sortEvents(events).reverse().filter(e => (e.action === 'start' || e.action === 'stop') && dateOf(e.ts) === today)
      .map(e => `<div class="row"><span class="num">${clock(e.ts)} · ${e.action} ${esc(name(e.cat))}${e.data && (e.data.triggeredBy || e.data.triggerRule) ? ' <span class="mute">(auto)</span>' : ''}</span>
      <span class="${state.status[e.id] === 'ok' ? 'mute' : 'warnText'}">${e.pending ? '⏳ ' : '✓ '}${state.status[e.id] === 'ok' ? '' : esc(state.status[e.id].replace(/_/g, ' '))}</span></div>`).join('');
    return `<h2>Running</h2>${running || '<p class="mute">Nothing running.</p>'}
      ${stopAllBtns ? `<div class="btn-row" style="margin-bottom:8px">${stopAllBtns}</div>` : ''}
      ${recent.length ? `<h2>Recent</h2><div class="row">${recent.map(c => `<button data-do="start" data-cat="${esc(c)}">${esc(name(c))}</button>`).join('')}</div>` : ''}
      <h2>Start</h2>${buttons ? `<div class="grid">${buttons}</div>` : `<div class="card">No categories yet. If you have synced before on another device, set up sync in Settings first.
      <p><button class="primary" data-do="defaults">Add my usual categories</button></p></div>`}
      <h2>Today's taps</h2><div class="card">${log || '<span class="mute">None.</span>'}</div>`;
  },
  History() {
    const days = {};
    state.sessions.slice().sort((a, b) => b.start - a.start).slice(0, 150).forEach(s => (days[dateOf(s.start)] = days[dateOf(s.start)] || []).push(s));
    return Object.entries(days).map(([d, list]) => `<h2>${d}</h2>` + list.map(s => `<div class="card row">
      <div><b>${esc(name(s.cat))}</b>${s.mult < 0 ? ' (subtracts)' : ''}<div class="mute num">${clock(s.start)}–${s.end == null ? 'running' : clock(s.end)} · ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}</div></div>
      <button data-do="edit" data-id="${esc(s.id)}">Edit</button></div>`).join('')).join('') || '<p class="mute">No sessions yet.</p>';
  },
  Summary() {
    const now = Date.now(), week = weekOf(now) + weekShift * 7;
    const s = buildSummaryCache(now, week), t = s.total;
    const tMeta = renderSummaryMetrics(t, s);
    const leftDaysLabel = s.isThisWeek ? ` · <b>${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}</b> (${fmtW(s.weightLeft)} eq) from today` : s.isFuture ? ` · ${s.daysLeft} days (${fmtW(s.weightLeft)} eq)` : '';
    const trend = items => {
      const v = Array.from({ length: 12 }, (_, i) => Math.max(0, hoursInWeek(s.intervals, items, week - (11 - i) * 7)));
      const max = Math.max(...v, 1);
      return `<div class="spark" title="12 weeks">${v.map(h => `<i style="height:${h / max * 100}%" title="${hours(h)}"></i>`).join('')}</div>`;
    };
    const card = r => {
      const m = renderSummaryMetrics(r, s);
      const k = esc(r.key);
      return `<div class="card">
        <div class="row"><b>${esc(keyName(r.key))}</b><span class="mute">${r.kind}</span></div>
        <div class="bar"><i data-live="${k}:bar" style="width:${m.pct}%"></i></div>
        <div class="num"><span data-live="${k}:done">${hours(r.done)}</span> of ${hours(m.totalGoal)}${r.carry ? ` <span class="mute">(incl. ${hours(r.carry)} carried)</span>` : ''}</div>
        <div class="num"><b data-live="${k}:left">${hours(r.left)}</b> left${leftDaysLabel}</div>
        ${m.todayBlock}
        ${dayTable(r, r.key)}
        ${trend(r.items)}
      </div>`;
    };
    const from = dayStart(dayIndex(now)), bars = s.intervals.filter(v => v.mult > 0 && v.end > from && v.start < from + DAY_MS)
      .map(v => `<i style="left:${Math.max(0, v.start - from) / DAY_MS * 100}%;width:${(Math.min(v.end, from + DAY_MS) - Math.max(v.start, from)) / DAY_MS * 100}%" title="${esc(name(v.cat))} (${clock(v.start)}–${clock(v.end)})"></i>`).join('');
    return `<div class="row" style="margin-top:14px"><button data-do="week" data-n="-1">◀</button><b>Week of ${weekLabel(week)}</b><button data-do="week" data-n="1">▶</button></div>
      <p class="mute num"><span data-live="__asof">As of ${clock(now)}</span> · Weights: ${esc(weightsSummary(s.weights))} (${fmtW(s.weekWeight)} eq)</p>
      <div class="card">
        <b>All categories</b>
        <div class="bar"><i data-live="__total__:bar" style="width:${tMeta.pct}%"></i></div>
        <div class="clock num"><span data-live="__total__:left">${hours(t.left)}</span> left</div>
        <div class="num"><span data-live="__total__:done">${hours(t.done)}</span> of ${hours(tMeta.totalGoal)}${t.carry ? ` <span class="mute">(incl. ${hours(t.carry)} carried)</span>` : ''}${leftDaysLabel}</div>
        ${tMeta.todayBlock}
        ${dayTable(t, '__total__')}
      </div>
      ${s.rows.map(card).join('') || '<p class="mute">No targets for this week. Add them under Plan.</p>'}
      <h2>Today, 00–24</h2><div class="timeline">${bars}</div>`;
  },
  Plan() {
    const all = liveCats(), tops = all.filter(c => !c.includes('.'));
    const week = weekOf(Date.now());
    const combos = Object.values(state.combos).filter(c => !c.archived);
    const rules = liveStopRules();
    const keys = all.concat(combos.map(c => 'combo:' + c.id));
    const curW = weightsFor(state.weights, week);
    const wSum = curW.reduce((a, b) => a + b, 0);
    const targets = keys.filter(k => targetFor(state.targets[k], week) != null)
      .map(k => `<div class="row"><span>${esc(keyName(k))}</span><span class="num">${targetFor(state.targets[k], week)}h (${hours(targetFor(state.targets[k], week))}) / week</span></div>`).join('');
    return `<h2>Groups and subgroups</h2>
      ${all.map(c => `<div class="card row" style="margin-left:${(c.split('.').length - 1) * 18}px"><span>${esc(name(c))}
      <span class="mute">${state.cats[c].pausesWork ? '· pauses work ' : ''}${state.cats[c].carry ? '· carries over' : ''}</span></span>
      <button data-do="cat" data-cat="${esc(c)}">Edit</button></div>`).join('')}
      <form data-form="cat" class="card"><input name="label" placeholder="New name" required maxlength="40">
      <select name="parent"><option value="">as a group</option>${options(all, c => 'under ' + name(c))}</select><button class="primary">Add</button></form>
      <h2>Day weights (Mon–Sun)</h2>
      <form data-form="weights" class="card">
        <div class="day-grid">${DAYS.map((d, i) => `<label>${d}<input name="w${i}" type="number" step="0.05" min="0" max="10" value="${curW[i]}" required></label>`).join('')}</div>
        <div class="btn-row" style="width:100%"><button class="primary">Save weights</button><button type="button" data-do="resetWeights">Reset Mon–Sat 1, Sun 0.5</button></div>
        <span class="mute">Total: ${fmtW(wSum)} day-equivalents. Applies from week of ${weekLabel(week)} until changed. Set a day to 0 for a rest day.</span>
      </form>
      <h2>Weekly targets</h2><div class="card">${targets || '<span class="mute">None yet.</span>'}</div>
      <form data-form="target" class="card"><select name="key">${options(keys, keyName)}</select>
      <input name="hours" type="number" step="any" min="0" max="168" placeholder="hours" required><button class="primary">Set</button>
      <span class="mute">Applies from this week until changed. 0 removes it.</span></form>
      <h2>Carried into this week</h2><form data-form="carry" class="card"><select name="key">${options(tops, name)}</select>
      <input name="hours" type="number" step="any" placeholder="hours" required><button>Override</button>
      <span class="mute">Use this for sick days, holidays or a starting balance.</span></form>
      <h2>Stop triggers</h2>
      ${rules.map(r => `<div class="card row"><div><b>${esc(r.name || (r.cat === '*' ? 'Stop all' : name(r.cat)))}</b>
        <div class="mute">On stop <b>${esc(r.cat === '*' ? 'all running' : name(r.cat))}</b> → ${esc(ruleSummary(r))}
        ${r.autoOnStop ? ' · auto on Stop' : ''}${r.showButton ? ' · quick button' : ''}</div></div>
        <div class="btn-row"><button data-do="editRule" data-id="${esc(r.id)}">Edit</button><button data-do="dropRule" data-id="${esc(r.id)}">Remove</button></div></div>`).join('')}
      <form data-form="stopRule" class="card">
        <input name="name" placeholder="Label (optional)" maxlength="40" style="width:100%">
        <label style="width:100%">When stopping <select name="cat"><option value="*">All running timers (*)</option>${options(all, name)}</select></label>
        <div style="width:100%"><div class="mute">Also stop:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div>
        <div style="width:100%"><div class="mute">Auto-start:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div>
        <label class="chk"><input type="checkbox" name="autoOnStop" checked> Auto-run on regular Stop button</label>
        <label class="chk"><input type="checkbox" name="showButton" checked> Show quick button on Home</label>
        <button class="primary">Add trigger</button>
        <span class="mute">Auto-triggered actions do not chain into other stop triggers (prevents loops). Starting a "pauses work" timer on weekdays 09–18 still subtracts from work.</span>
      </form>
      <h2>Combinations</h2>
      ${combos.map(c => `<div class="card row"><span><b>${esc(c.name)}</b> <span class="mute">${esc(c.items.map(name).join(' + '))}</span></span>
      <button data-do="dropCombo" data-id="${esc(c.id)}">Remove</button></div>`).join('')}
      <form data-form="combo" class="card"><input name="name" placeholder="Combination name" required maxlength="40">
      ${all.map(c => `<label class="chk"><input type="checkbox" name="items" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}
      <button class="primary">Create</button></form>`;
  },
  Settings() {
    return `<h2>Sync</h2><form data-form="settings" class="card">
      <input name="url" type="url" placeholder="Apps Script web app URL" value="${esc(conf('url'))}" style="width:100%">
      <input name="key" type="password" placeholder="Secret key" value="${esc(conf('key'))}">
      <input name="device" placeholder="Device name (iphone, mac…)" value="${esc(conf('device'))}" maxlength="20">
      <button class="primary">Save</button></form>
      <p class="mute">${events.length} events on this device, ${events.filter(e => e.pending).length} waiting.</p>
      <button data-do="export">Export data (JSON)</button>`;
  },
};

function updateSummaryLive() {
  if (tab !== 'Summary' || !summaryCache) return;
  const now = Date.now();
  if (dayIndex(now) !== summaryCache.day) { refresh(); return; }
  const asof = document.querySelector('[data-live="__asof"]');
  if (asof) asof.textContent = `As of ${clock(now)}`;
  if (!Object.keys(state.running).length || !summaryCache.full.isThisWeek) return;

  const ivs = intervals(summaryCache.liveState, now);
  const s = summarize(summaryCache.liveState, now, summaryCache.week, ivs, summaryCache.carryCache);
  const set = (k, field, text) => {
    const el = document.querySelector(`[data-live="${k}:${field}"]`);
    if (el) el.textContent = text;
  };
  const setHtml = (k, field, html) => {
    const el = document.querySelector(`[data-live="${k}:${field}"]`);
    if (el) el.innerHTML = html;
  };
  const patch = (r, key) => {
    const totalGoal = r.target + r.carry;
    const bar = document.querySelector(`[data-live="${key}:bar"]`);
    if (bar) bar.style.width = `${Math.min(100, r.done / (totalGoal || 1) * 100)}%`;
    set(key, 'done', hours(r.done));
    set(key, 'left', hours(r.left));
    set(key, 'tdone', hours(r.doneToday));
    set(key, 'ttgt', hours(r.todayTarget));
    setHtml(key, 'tleft', s.todayWeight === 0 ? ' (rest day)' : r.todayLeft > SEC_EPS ? ` · <b>${hours(r.todayLeft)}</b> left today` : ' · <b class="okText">done today</b>');
    set(key, 'sp', `${hours(r.startPacePerUnit)}/eq`);
    const p = paceDeltaText(r.startPacePerUnit, r.basePerUnit);
    const spd = document.querySelector(`[data-live="${key}:spd"]`);
    if (spd) { spd.textContent = ` · ${p.text}`; spd.className = p.cls; }
    if (s.weightAfterToday > 0) set(key, 'next', `${hours(r.nextPacePerUnit)}/eq`);
    r.byDay.forEach(d => {
      set(key, `d${d.wd}a`, hours(d.actual));
      const df = document.querySelector(`[data-live="${key}:d${d.wd}f"]`);
      if (df) {
        df.textContent = signedHours(d.diff);
        df.className = 'num ' + (d.diff == null ? 'mute' : d.diff < -SEC_EPS && (d.isPast || d.isToday) ? 'badText' : d.diff >= -SEC_EPS && d.actual > 0 ? 'okText' : 'mute');
      }
    });
  };
  patch(s.total, '__total__');
  s.rows.forEach(r => patch(r, r.key));
}

function refresh() {
  state = derive(events);
  // don't wipe a form that is being typed into
  if (!(document.activeElement && document.activeElement.closest('#view form'))) render();
  paintSync();
}
function render() {
  $('#view').innerHTML = screens[tab]();
  $('#nav').innerHTML = Object.keys(screens).map(t => `<button data-tab="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('');
}

function dialog(html) {
  const d = $('#dialog');
  d.innerHTML = html + '<p><button data-do="close">Close</button></p>';
  d.showModal();
}

const actions = {
  start: b => tap('start', b.dataset.cat),
  stop: b => stopWithRules(b.dataset.cat, null),
  stopOnly: b => tap('stop', b.dataset.cat),
  runRule: b => {
    const r = state.stopRules[b.dataset.id];
    if (r && !r.archived) stopWithRules(r.cat, [r]);
  },
  pick: b => {
    const c = b.dataset.cat, subs = liveCats().filter(x => x.startsWith(c + '.'));
    if (!subs.length) return tap('start', c);
    dialog([c, ...subs].map(x => `<button data-do="start" data-cat="${esc(x)}" style="width:100%">${esc(name(x))}</button>`).join(''));
  },
  close: () => {},
  week: b => { weekShift += +b.dataset.n; render(); },
  defaults: async () => {
    for (const c of DEFAULTS) await record('cat', c, { pausesWork: c !== 'work', carry: c === 'work' || c === 'cari-kerja' }, { batch: true });
    refresh(); sync();
  },
  resetWeights: () => { if (document.activeElement) document.activeElement.blur(); return record('weights', '', { week: weekOf(Date.now()), weights: DEFAULT_WEIGHTS.slice() }); },
  cat: b => {
    const c = state.cats[b.dataset.cat];
    dialog(`<form data-form="editCat" data-cat="${esc(c.path)}"><input name="label" value="${esc(c.label || c.path.split('.').pop())}" maxlength="40" required>
      <label class="chk"><input type="checkbox" name="pausesWork" ${c.pausesWork ? 'checked' : ''}> Pauses work (weekdays 09–18)</label>
      ${c.path.includes('.') ? '' : `<label class="chk"><input type="checkbox" name="carry" ${c.carry ? 'checked' : ''}> Carry unfinished hours over</label>`}
      <label class="chk"><input type="checkbox" name="archived"> Archive (history is kept)</label><button class="primary">Save</button></form>`);
  },
  editRule: b => {
    const r = state.stopRules[b.dataset.id];
    if (!r) return;
    const all = liveCats();
    dialog(`<b>Edit stop trigger</b><form data-form="editStopRule" data-id="${esc(r.id)}">
      <input name="name" value="${esc(r.name)}" placeholder="Label (optional)" maxlength="40" style="width:100%">
      <label style="width:100%">When stopping <select name="cat"><option value="*"${r.cat === '*' ? ' selected' : ''}>All running timers (*)</option>
      ${all.map(c => `<option value="${esc(c)}"${r.cat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}</select></label>
      <div style="width:100%"><div class="mute">Also stop:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"${r.stopCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div>
      <div style="width:100%"><div class="mute">Auto-start:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"${r.startCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div>
      <label class="chk"><input type="checkbox" name="autoOnStop"${r.autoOnStop ? ' checked' : ''}> Auto-run on regular Stop button</label>
      <label class="chk"><input type="checkbox" name="showButton"${r.showButton ? ' checked' : ''}> Show quick button on Home</label>
      <button class="primary">Save</button></form>`);
  },
  dropRule: b => {
    const r = state.stopRules[b.dataset.id];
    if (r) record('stop_rule', '', Object.assign({}, r, { archived: true }));
  },
  dropCombo: b => record('combo', '', Object.assign({}, state.combos[b.dataset.id], { archived: true })),
  edit: b => {
    const s = state.sessions.find(x => x.id === b.dataset.id);
    dialog(`<b>${esc(name(s.cat))}</b><form data-form="editSession" data-id="${esc(s.id)}">
      <label>Start <input type="datetime-local" step="1" name="start" value="${inputTime(s.start)}" required></label>
      <label>End <input type="datetime-local" step="1" name="end" value="${s.end == null ? '' : inputTime(s.end)}"></label>
      <button class="primary">Save</button> <button name="del" value="1">Delete session</button></form>`);
  },
  export: () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(events)], { type: 'application/json' }));
    a.download = 'tracker-events.json';
    a.click();
  },
};

const forms = {
  cat: (f, d) => {
    const slug = d.get('label').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const parent = d.get('parent'), path = parent ? parent + '.' + slug : slug;
    if (!slug) return toast('Use letters or numbers in the name.');
    if (state.cats[path] && !state.cats[path].archived) return toast('That name already exists.');
    return record('cat', path, { label: d.get('label').trim(), pausesWork: path.split('.')[0] !== 'work' });
  },
  editCat: (f, d) => record('cat', f.dataset.cat, { label: d.get('label').trim(), pausesWork: d.has('pausesWork'), carry: d.has('carry'), archived: d.has('archived') }),
  weights: (f, d) => {
    const w = DAYS.map((_, i) => +d.get('w' + i));
    if (w.some(x => !isFinite(x) || x < 0)) return toast('Weights must be 0 or greater.');
    if (w.reduce((a, b) => a + b, 0) <= 0) return toast('At least one day weight must be > 0.');
    return record('weights', '', { week: weekOf(Date.now()), weights: w });
  },
  target: (f, d) => d.get('key') && record('target', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  carry: (f, d) => d.get('key') && record('carry', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  combo: (f, d) => d.getAll('items').length ? record('combo', '', { id: newId(), name: d.get('name').trim(), items: d.getAll('items') }) : toast('Pick at least one item.'),
  stopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats');
    if (!stopCats.length && !startCats.length) return toast('Pick at least one timer to start or stop.');
    return record('stop_rule', '', {
      id: newId(), name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, autoOnStop: d.has('autoOnStop'), showButton: d.has('showButton'), archived: false
    });
  },
  editStopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats');
    if (!stopCats.length && !startCats.length) return toast('Pick at least one timer to start or stop.');
    return record('stop_rule', '', {
      id: f.dataset.id, name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, autoOnStop: d.has('autoOnStop'), showButton: d.has('showButton'), archived: false
    });
  },
  editSession: (f, d, button) => {
    const ref = f.dataset.id;
    if (button && button.name === 'del') return record('edit', '', { ref, deleted: true });
    const read = v => {
      if (!v) return null;
      const norm = v.length === 16 ? v + ':00' : v;
      const ms = Date.parse(norm + '+07:00');
      return isFinite(ms) ? ms : null;
    };
    const start = read(d.get('start')), end = read(d.get('end'));
    if (start == null) return toast('Invalid start time.');
    if (end != null && end < start) return toast('End is before start.');
    return record('edit', '', { ref, start, end });
  },
  settings: (f, d) => {
    if (d.get('url') !== conf('url')) { conf('cursor', 0); conf('lastSync', ''); }
    ['url', 'key', 'device'].forEach(k => conf(k, d.get(k).trim()));
    toast('Saved.'); sync();
  },
};

document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'sync') return sync();
  if (b.dataset.tab) { tab = b.dataset.tab; weekShift = 0; return render(); }
  if (b.dataset.do) {
    if (b.closest('dialog')) $('#dialog').close();
    actions[b.dataset.do](b);
  }
});
document.addEventListener('toggle', e => {
  const det = e.target;
  if (det.dataset && det.dataset.detail) {
    if (det.open) openDetails.add(det.dataset.detail);
    else openDetails.delete(det.dataset.detail);
  }
}, true);
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, d = new FormData(f);
  if (document.activeElement) document.activeElement.blur();
  if (f.closest('dialog')) $('#dialog').close();
  forms[f.dataset.form](f, d, e.submitter);
});

setInterval(() => {
  document.querySelectorAll('[data-since]').forEach(el => { el.textContent = elapsed(Date.now() - el.dataset.since); });
  updateSummaryLive();
}, 1000);
setInterval(sync, 60000);
addEventListener('online', sync);
addEventListener('offline', paintSync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); sync(); } });

openDb().then(() => {
  refresh(); sync();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then(reg => reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) {
          toast('New version ready.', 'Reload', () => { w.postMessage('update'); setTimeout(() => location.reload(), 500); });
        }
      });
    }));
  }
}).catch(err => { $('#view').textContent = 'Could not open local storage: ' + err.message; });
