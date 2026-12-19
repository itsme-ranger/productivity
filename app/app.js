'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const conf = (k, v) => v === undefined ? localStorage.getItem(k) || '' : localStorage.setItem(k, v);
const DEFAULTS = ['work', 'cari-kerja', 'biz', 'sport', 'bersih2', 'belanja-penting', 'cari-kos', 'hp-storage', 'productivity', 'baca', 'killing-time'];

let db, events = [], state, tab = 'Home', weekShift = 0, syncError = '', syncing = false;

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
async function record(action, cat, data) {
  const last = events.reduce((m, e) => Math.max(m, e.ts), 0);
  const e = { id: newId(), ts: Math.max(Date.now(), last > Date.now() + 60000 ? 0 : last + 1),
    device: conf('device') || 'device', action, cat: cat || '', data: data || {}, pending: 1 };
  await save([e]);
  events.push(e);
  refresh();
  sync();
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
const clock = ts => new Date(ts + TZ_MS).toISOString().slice(11, 16);
const dateOf = ts => new Date(ts + TZ_MS).toISOString().slice(0, 10);
const inputTime = ts => new Date(ts + TZ_MS).toISOString().slice(0, 16);
const hours = h => (h < 0 ? '-' : '') + Math.floor(Math.round(Math.abs(h) * 60) / 60) + 'h ' + String(Math.round(Math.abs(h) * 60) % 60).padStart(2, '0') + 'm';
const elapsed = ms => [ms / 3600000, ms / 60000 % 60, ms / 1000 % 60].map(x => String(Math.floor(x)).padStart(2, '0')).join(':');
const name = path => path.split('.').map((p, i, a) => (state.cats[a.slice(0, i + 1).join('.')] || {}).label || p).join(' › ');
const liveCats = () => Object.values(state.cats).filter(c => !c.archived &&
  !(c.path.includes('.') && (state.cats[c.path.split('.')[0]] || {}).archived)).map(c => c.path).sort();
const keyName = key => key.startsWith('combo:') ? (state.combos[key.slice(6)] || {}).name || key : name(key);
const options = (list, label) => list.map(v => `<option value="${esc(v)}">${esc(label ? label(v) : v)}</option>`).join('');

let toastTimer;
function toast(text, label, act) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>` + (label ? `<button>${esc(label)}</button>` : '');
  if (label) t.querySelector('button').onclick = () => { t.hidden = true; act(); };
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}

async function tap(action, cat) {
  const e = await record(action, cat);
  const s = state.status[e.id];
  const undo = () => record('void', '', { ref: e.id });
  if (s === 'ignored_already_running') toast(`⚠ ${name(cat)} is already running. Tap recorded anyway.`);
  else if (s === 'ignored_not_running') toast(`⚠ Nothing to stop. Tap recorded anyway.`, 'Start it', () => tap('start', cat));
  else toast(`${action === 'start' ? '▶' : '■'} ${name(cat)} ${action === 'start' ? 'started' : 'stopped'}`, 'Undo', undo);
}

// ---------- screens ----------
const screens = {
  Home() {
    const running = Object.values(state.running).map(r => `<div class="card row">
      <div><b>${esc(name(r.cat))}</b><div class="mute">since ${clock(r.start)} · ${esc(r.device)}</div></div>
      <span class="clock" data-since="${r.start}">${elapsed(Date.now() - r.start)}</span>
      <button class="primary" data-do="stop" data-cat="${esc(r.cat)}">Stop</button></div>`).join('');
    const all = liveCats(), tops = [...new Set(all.map(c => c.split('.')[0]))];
    const buttons = tops.map(c => `<button data-do="pick" data-cat="${esc(c)}">${esc(name(c))}${all.some(x => x.startsWith(c + '.')) ? ' ▸' : ''}</button>`).join('');
    const recent = [...new Set(state.sessions.filter(s => !s.imported && s.cat.includes('.') && all.includes(s.cat))
      .sort((a, b) => b.start - a.start).map(s => s.cat))].slice(0, 4);
    const today = dateOf(Date.now());
    const log = sortEvents(events).reverse().filter(e => (e.action === 'start' || e.action === 'stop') && dateOf(e.ts) === today)
      .map(e => `<div class="row"><span>${clock(e.ts)} · ${e.action} ${esc(name(e.cat))}</span>
        <span class="${state.status[e.id] === 'ok' ? 'mute' : 'warnText'}">${e.pending ? '⏳ ' : '✓ '}${state.status[e.id] === 'ok' ? '' : esc(state.status[e.id].replace(/_/g, ' '))}</span></div>`).join('');
    return `<h2>Running</h2>${running || '<p class="mute">Nothing running.</p>'}
      ${recent.length ? `<h2>Recent</h2><div class="row">${recent.map(c => `<button data-do="start" data-cat="${esc(c)}">${esc(name(c))}</button>`).join('')}</div>` : ''}
      <h2>Start</h2>${buttons ? `<div class="grid">${buttons}</div>` : `<div class="card">No categories yet. If you have synced before on another device, set up sync in Settings first.
      <p><button class="primary" data-do="defaults">Add my usual categories</button></p></div>`}
      <h2>Today's taps</h2><div class="card">${log || '<span class="mute">None.</span>'}</div>`;
  },
  History() {
    const days = {};
    state.sessions.slice().sort((a, b) => b.start - a.start).slice(0, 150).forEach(s => (days[dateOf(s.start)] = days[dateOf(s.start)] || []).push(s));
    return Object.entries(days).map(([d, list]) => `<h2>${d}</h2>` + list.map(s => `<div class="card row">
      <div><b>${esc(name(s.cat))}</b>${s.mult < 0 ? ' (subtracts)' : ''}<div class="mute">${clock(s.start)}–${s.end == null ? 'running' : clock(s.end)} · ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}</div></div>
      <button data-do="edit" data-id="${esc(s.id)}">Edit</button></div>`).join('')).join('') || '<p class="mute">No sessions yet.</p>';
  },
  Summary() {
    const now = Date.now(), week = weekOf(now) + weekShift * 7, s = summarize(state, now, week), t = s.total;
    const pace = r => r.perDay == null ? '' : ` · <b>${hours(r.perDay)}/day</b> for ${s.daysLeft} day${s.daysLeft > 1 ? 's' : ''}`;
    const trend = items => {
      const v = Array.from({ length: 12 }, (_, i) => Math.max(0, hoursInWeek(s.intervals, items, week - (11 - i) * 7)));
      const max = Math.max(...v, 1);
      return `<div class="spark" title="12 weeks">${v.map(h => `<i style="height:${h / max * 100}%" title="${hours(h)}"></i>`).join('')}</div>`;
    };
    const card = r => `<div class="card"><div class="row"><b>${esc(keyName(r.key))}</b><span class="mute">${r.kind}</span></div>
      <div class="bar"><i style="width:${Math.min(100, r.done / (r.target + r.carry || 1) * 100)}%"></i></div>
      <div>${hours(r.done)} of ${hours(r.target + r.carry)}${r.carry ? ` <span class="mute">(incl. ${hours(r.carry)} carried)</span>` : ''}</div>
      <div>${hours(r.left)} left${pace(r)}</div>${trend(r.items)}</div>`;
    const from = dayStart(dayIndex(now)), bars = s.intervals.filter(v => v.mult > 0 && v.end > from && v.start < from + DAY_MS)
      .map(v => `<i style="left:${Math.max(0, v.start - from) / DAY_MS * 100}%;width:${(Math.min(v.end, from + DAY_MS) - Math.max(v.start, from)) / DAY_MS * 100}%" title="${esc(name(v.cat))}"></i>`).join('');
    return `<div class="row" style="margin-top:14px"><button data-do="week" data-n="-1">◀</button><b>Week of ${weekLabel(week)}</b><button data-do="week" data-n="1">▶</button></div>
      <p class="mute">As of ${clock(now)}</p>
      <div class="card"><b>All categories</b><div class="clock">${hours(t.left)} left</div><div>${hours(t.done)} of ${hours(t.target + t.carry)}${pace(t)}</div></div>
      ${s.rows.map(card).join('') || '<p class="mute">No targets for this week. Add them under Plan.</p>'}
      <h2>Today, 00–24</h2><div class="timeline">${bars}</div>`;
  },
  Plan() {
    const all = liveCats(), tops = all.filter(c => !c.includes('.'));
    const week = weekOf(Date.now());
    const combos = Object.values(state.combos).filter(c => !c.archived);
    const keys = all.concat(combos.map(c => 'combo:' + c.id));
    const targets = keys.filter(k => targetFor(state.targets[k], week) != null)
      .map(k => `<div class="row"><span>${esc(keyName(k))}</span><span>${targetFor(state.targets[k], week)}h / week</span></div>`).join('');
    return `<h2>Groups and subgroups</h2>
      ${all.map(c => `<div class="card row" style="margin-left:${(c.split('.').length - 1) * 18}px"><span>${esc(name(c))}
        <span class="mute">${state.cats[c].pausesWork ? '· pauses work ' : ''}${state.cats[c].carry ? '· carries over' : ''}</span></span>
        <button data-do="cat" data-cat="${esc(c)}">Edit</button></div>`).join('')}
      <form data-form="cat" class="card"><input name="label" placeholder="New name" required maxlength="40">
        <select name="parent"><option value="">as a group</option>${options(all, c => 'under ' + name(c))}</select><button class="primary">Add</button></form>
      <h2>Weekly targets</h2><div class="card">${targets || '<span class="mute">None yet.</span>'}</div>
      <form data-form="target" class="card"><select name="key">${options(keys, keyName)}</select>
        <input name="hours" type="number" step="0.25" min="0" max="168" placeholder="hours" required><button class="primary">Set</button>
        <span class="mute">Applies from this week until changed. 0 removes it.</span></form>
      <h2>Carried into this week</h2><form data-form="carry" class="card"><select name="key">${options(tops, name)}</select>
        <input name="hours" type="number" step="0.25" placeholder="hours" required><button>Override</button>
        <span class="mute">Use this for sick days, holidays or a starting balance.</span></form>
      <h2>Combinations</h2>
      ${combos.map(c => `<div class="card row"><span><b>${esc(c.name)}</b> <span class="mute">${esc(c.items.map(name).join(' + '))}</span></span>
        <button data-do="dropCombo" data-id="${esc(c.id)}">Remove</button></div>`).join('')}
      <form data-form="combo" class="card"><input name="name" placeholder="Combination name" required maxlength="40">
        ${all.map(c => `<label><input type="checkbox" name="items" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}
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
  stop: b => tap('stop', b.dataset.cat),
  pick: b => {
    const c = b.dataset.cat, subs = liveCats().filter(x => x.startsWith(c + '.'));
    if (!subs.length) return tap('start', c);
    dialog([c, ...subs].map(x => `<button data-do="start" data-cat="${esc(x)}" style="width:100%">${esc(name(x))}</button>`).join(''));
  },
  close: () => {},
  week: b => { weekShift += +b.dataset.n; render(); },
  defaults: async () => {
    for (const c of DEFAULTS) await record('cat', c, { pausesWork: c !== 'work', carry: c === 'work' || c === 'cari-kerja' });
  },
  cat: b => {
    const c = state.cats[b.dataset.cat];
    dialog(`<form data-form="editCat" data-cat="${esc(c.path)}"><input name="label" value="${esc(c.label || c.path.split('.').pop())}" maxlength="40" required>
      <label><input type="checkbox" name="pausesWork" ${c.pausesWork ? 'checked' : ''}> Pauses work (weekdays 09–18)</label>
      ${c.path.includes('.') ? '' : `<label><input type="checkbox" name="carry" ${c.carry ? 'checked' : ''}> Carry unfinished hours over</label>`}
      <label><input type="checkbox" name="archived"> Archive (history is kept)</label><button class="primary">Save</button></form>`);
  },
  dropCombo: b => record('combo', '', Object.assign({}, state.combos[b.dataset.id], { archived: true })),
  edit: b => {
    const s = state.sessions.find(x => x.id === b.dataset.id);
    dialog(`<b>${esc(name(s.cat))}</b><form data-form="editSession" data-id="${esc(s.id)}">
      <label>Start <input type="datetime-local" name="start" value="${inputTime(s.start)}" required></label>
      <label>End <input type="datetime-local" name="end" value="${s.end == null ? '' : inputTime(s.end)}"></label>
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
  target: (f, d) => d.get('key') && record('target', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  carry: (f, d) => d.get('key') && record('carry', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  combo: (f, d) => d.getAll('items').length ? record('combo', '', { id: newId(), name: d.get('name').trim(), items: d.getAll('items') }) : toast('Pick at least one item.'),
  editSession: (f, d, button) => {
    const ref = f.dataset.id;
    if (button && button.name === 'del') return record('edit', '', { ref, deleted: true });
    const read = v => v ? Date.parse(v + ':00+07:00') : null;
    const start = read(d.get('start')), end = read(d.get('end'));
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
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, d = new FormData(f);
  if (document.activeElement) document.activeElement.blur();
  if (f.closest('dialog')) $('#dialog').close();
  forms[f.dataset.form](f, d, e.submitter);
});

setInterval(() => document.querySelectorAll('[data-since]').forEach(el => { el.textContent = elapsed(Date.now() - el.dataset.since); }), 1000);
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
