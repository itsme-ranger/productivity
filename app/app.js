'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const conf = (k, v) => v === undefined ? localStorage.getItem(k) || '' : localStorage.setItem(k, v);
const DEFAULTS = ['work', 'cari-kerja', 'biz', 'sport', 'bersih2', 'belanja-penting', 'cari-kos', 'hp-storage', 'productivity', 'baca', 'killing-time'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SEC_EPS = 0.5 / 3600; // half-second tolerance matching seconds display rounding
const BASE_TITLE = document.title || 'Time Tracker';

let db, events = [], state, tab = 'Home', weekShift = 0, syncError = '', syncing = false;
let historyCat = '', historyLimit = 150;
let openDetails = new Set(); // summary cards are collapsed unless added here
let summaryCache = null; // { week, day, carryCache, liveState, full }
let storageInfo = { persisted: null, usage: null, quota: null };
let activeAlarms = [];
let audioCtx = null;
let lastChimeAt = 0;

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
function replaceAllEvents(list) {
  return new Promise((ok, fail) => {
    const t = db.transaction('events', 'readwrite');
    const store = t.objectStore('events');
    store.clear();
    list.forEach(e => store.put(e));
    t.oncomplete = ok; t.onerror = () => fail(t.error);
  });
}
async function checkStorageStatus() {
  try {
    if (navigator.storage && navigator.storage.persisted) {
      storageInfo.persisted = await navigator.storage.persisted();
    }
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      storageInfo.usage = est.usage != null ? est.usage : null;
      storageInfo.quota = est.quota != null ? est.quota : null;
    }
  } catch (_) {}
}
async function record(action, cat, data, opts) {
  const last = events.reduce((m, e) => Math.max(m, e.ts), 0);
  const e = {
    id: newId(),
    ts: Math.max(Date.now(), last > Date.now() + 60000 ? 0 : last + 1),
    device: conf('device') || 'device',
    action,
    cat: cat || '',
    data: data || {},
    pending: 1
  };
  await save([e]);
  events.push(e);
  if (!opts || !opts.batch) {
    refresh();
    sync();
  }
  return e;
}

// ---------- alarms (active runtime state in localStorage) ----------
function loadActiveAlarms() {
  try {
    const raw = localStorage.getItem('alarms_active');
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}
function saveActiveAlarms() {
  try { localStorage.setItem('alarms_active', JSON.stringify(activeAlarms)); } catch (_) {}
}
function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  } catch (_) {}
}
function playChime() {
  try {
    unlockAudio();
    if (!audioCtx || audioCtx.state !== 'running') return;
    const now = audioCtx.currentTime;
    [880, 1046.5, 1318.5].forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.14);
      gain.gain.setValueAtTime(0.0001, now + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.22, now + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.14 + 0.28);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now + i * 0.14);
      osc.stop(now + i * 0.14 + 0.3);
    });
  } catch (_) {}
}
function triggerVibrate() {
  try {
    if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 500]);
  } catch (_) {}
}
function notifyAlarm(inst) {
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('Alarm: ' + inst.name, { body: 'Countdown finished.', tag: 'alarm-' + inst.instanceId });
    }
  } catch (_) {}
}
function launchAlarm(alarmDef, opts) {
  if (!alarmDef) return;
  const durationSec = Math.max(1, Math.round(Number(alarmDef.durationSec) || 60));
  const snoozeSec = Math.max(10, Math.round(Number(alarmDef.snoozeSec) || 300));
  const now = Date.now();
  // Avoid duplicate active instance for the same saved alarm preset if fired by rule.
  if (alarmDef.id && !(opts && opts.allowDuplicate)) {
    const existing = activeAlarms.find(a => a.alarmId === alarmDef.id && !a.ringing);
    if (existing) {
      existing.endsAt = now + durationSec * 1000;
      existing.durationSec = durationSec;
      saveActiveAlarms();
      paintRingBanner();
      if (tab === 'Home') render();
      return existing;
    }
  }
  const inst = {
    instanceId: newId(),
    alarmId: alarmDef.id || '',
    name: alarmDef.name || 'Countdown',
    durationSec,
    snoozeSec,
    sound: alarmDef.sound !== false,
    vibrate: alarmDef.vibrate !== false,
    startedAt: now,
    endsAt: now + durationSec * 1000,
    ringing: false,
    snoozeCount: 0
  };
  activeAlarms.push(inst);
  saveActiveAlarms();
  paintRingBanner();
  if (tab === 'Home' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
  return inst;
}
function snoozeAlarm(instanceId, customSec) {
  const a = activeAlarms.find(x => x.instanceId === instanceId);
  if (!a) return;
  const s = Math.max(10, Math.round(customSec || a.snoozeSec || 300));
  a.startedAt = Date.now();
  a.endsAt = Date.now() + s * 1000;
  a.durationSec = s;
  a.ringing = false;
  a.snoozeCount = (a.snoozeCount || 0) + 1;
  saveActiveAlarms();
  paintRingBanner();
  if (tab === 'Home') render();
  toast(`Snoozed ${a.name} (+${fmtDurShort(s)})`);
}
function extendAlarm(instanceId, addSec) {
  const a = activeAlarms.find(x => x.instanceId === instanceId);
  if (!a) return;
  const base = Math.max(Date.now(), a.endsAt);
  a.endsAt = base + addSec * 1000;
  a.durationSec = Math.max(a.durationSec, Math.round((a.endsAt - a.startedAt) / 1000));
  a.ringing = false;
  saveActiveAlarms();
  paintRingBanner();
  updateAlarmsLive();
}
function dismissAlarm(instanceId) {
  activeAlarms = activeAlarms.filter(x => x.instanceId !== instanceId);
  saveActiveAlarms();
  paintRingBanner();
  if (tab === 'Home' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
}
function checkAlarms() {
  if (!activeAlarms.length) {
    if (document.title !== BASE_TITLE) document.title = BASE_TITLE;
    return;
  }
  const now = Date.now();
  let newlyRung = false;
  let ringingList = [];
  activeAlarms.forEach(a => {
    if (now >= a.endsAt) {
      if (!a.ringing) {
        a.ringing = true;
        newlyRung = true;
        notifyAlarm(a);
      }
      ringingList.push(a);
    }
  });
  if (newlyRung) {
    saveActiveAlarms();
    paintRingBanner();
    if (tab === 'Home' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
  }
  if (ringingList.length) {
    document.title = (Math.floor(now / 1000) % 2 === 0 ? '🔔 ' : '⏰ ') + ringingList[0].name + ' — ' + BASE_TITLE;
    if (newlyRung || now - lastChimeAt >= 4000) {
      lastChimeAt = now;
      if (ringingList.some(x => x.sound)) playChime();
      if (ringingList.some(x => x.vibrate)) triggerVibrate();
    }
  } else if (document.title !== BASE_TITLE) {
    document.title = BASE_TITLE;
  }
  updateAlarmsLive();
}
let lastRingSig = '';
function paintRingBanner() {
  const banner = $('#ring-banner');
  if (!banner) return;
  const ringing = activeAlarms.filter(a => a.ringing);
  if (!ringing.length) {
    lastRingSig = '';
    banner.hidden = true;
    banner.innerHTML = '';
    if (document.title !== BASE_TITLE) document.title = BASE_TITLE;
    return;
  }
  const sig = ringing.map(a => a.instanceId + ':' + a.snoozeSec).join('|');
  banner.hidden = false;
  if (sig !== lastRingSig) {
    lastRingSig = sig;
    banner.innerHTML = ringing.map(a => `
      <div class="ring-row" style="margin-bottom:${ringing.length > 1 ? '8px' : '0'}">
        <div><b>🔔 ${esc(a.name)}</b> <span class="num" data-ring-overdue="${esc(a.instanceId)}">· overdue ${fmtCountdown(Date.now() - a.endsAt)}</span></div>
        <div class="btn-row" style="margin-top:0">
          <button class="small" data-do="snoozeAlarm" data-id="${esc(a.instanceId)}">Snooze ${fmtDurShort(a.snoozeSec)}</button>
          <button class="small" data-do="dismissAlarm" data-id="${esc(a.instanceId)}">Dismiss</button>
        </div>
      </div>`).join('');
  }
}
function updateAlarmsLive() {
  const now = Date.now();
  activeAlarms.forEach(a => {
    const remEl = document.querySelector(`[data-alarm-rem="${a.instanceId}"]`);
    const barEl = document.querySelector(`[data-alarm-bar="${a.instanceId}"]`);
    const ovEl = document.querySelector(`[data-ring-overdue="${a.instanceId}"]`);
    const remMs = a.endsAt - now;
    if (remEl) remEl.textContent = a.ringing ? 'RINGING +' + fmtCountdown(now - a.endsAt) : fmtCountdown(Math.max(0, remMs));
    if (ovEl && a.ringing) ovEl.textContent = '· overdue ' + fmtCountdown(now - a.endsAt);
    if (barEl) {
      const total = Math.max(1000, a.durationSec * 1000);
      const pct = a.ringing ? 100 : Math.min(100, Math.max(0, (total - remMs) / total * 100));
      barEl.style.width = pct + '%';
    }
  });
}

// ---------- sync ----------
async function sync() {
  if (syncing || !conf('url') || !navigator.onLine) return paintSync();
  syncing = true; syncError = ''; paintSync();
  try {
    let more = true;
    while (more) {
      const batch = events.filter(e => e.pending).slice(0, 500);
      const res = await fetch(conf('url'), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          key: conf('key'),
          since: +conf('cursor') || 0,
          events: batch.map(({ pending, ...e }) => e)
        })
      });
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
const fmtW = w => Number(Number(w).toFixed(2)).toString();
const fmtDurShort = sec => {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60), r = s % 60;
  if (!m) return r + 's';
  return r ? `${m}m ${r}s` : `${m}m`;
};
const fmtCountdown = ms => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  return hh > 0
    ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
};
const fmtBytes = b => {
  if (b == null || !isFinite(b)) return '—';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
};
const parseWibDateTime = (dateStr, timeStr) => {
  const d = String(dateStr || '').trim();
  const t = String(timeStr || '').trim();
  if (!d && !t) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return NaN;
  const m = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return NaN;
  const hh = +m[1], mm = +m[2], ss = m[3] != null ? +m[3] : 0;
  if (hh > 23 || mm > 59 || ss > 59) return NaN;
  const norm = `${d}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+07:00`;
  return Date.parse(norm);
};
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
const elapsed = ms => [ms / 3600000, ms / 60000 % 60, ms / 1000 % 60].map(x => String(Math.floor(Math.max(0, x))).padStart(2, '0')).join(':');
const name = path => path.split('.').map((p, i, a) => (state.cats[a.slice(0, i + 1).join('.')] || {}).label || p).join(' › ');
const liveCats = () => {
  const raw = Object.values(state.cats).filter(c => !c.archived &&
    !(c.path.includes('.') && (state.cats[c.path.split('.')[0]] || {}).archived)).map(c => c.path);
  return orderedPaths(raw, state.catOrders);
};
const siblingsOf = (path, list) => {
  const idx = path.lastIndexOf('.');
  const parent = idx < 0 ? '' : path.slice(0, idx);
  return list.filter(p => {
    const i = p.lastIndexOf('.');
    return (i < 0 ? '' : p.slice(0, i)) === parent;
  });
};
const keyName = key => key.startsWith('combo:') ? (state.combos[key.slice(6)] || {}).name || key : name(key);
const options = (list, label) => list.map(v => `<option value="${esc(v)}">${esc(label ? label(v) : v)}</option>`).join('');
const liveStopRules = () => Object.values(state.stopRules || {}).filter(r => !r.archived);
const liveAlarms = () => Object.values(state.alarms || {}).filter(a => !a.archived);
const rulesForStop = cat => liveStopRules().filter(r => r.autoOnStop && r.cat === cat);
const alarmsForEvent = (triggerOn, cat) => liveAlarms().filter(a => a.triggerOn === triggerOn && (a.cat === '*' || (a.cat && matches(cat, a.cat))));
const alarmSummary = a => {
  const parts = [fmtDurShort(a.durationSec)];
  if (a.triggerOn === 'start') parts.push('on start ' + (a.cat === '*' ? 'any' : name(a.cat)));
  else if (a.triggerOn === 'stop') parts.push('on stop ' + (a.cat === '*' ? 'any' : name(a.cat)));
  else parts.push('manual / rule');
  if (a.sound) parts.push('sound');
  if (a.vibrate) parts.push('vibrate');
  return parts.join(' · ');
};
const ruleSummary = r => {
  const parts = [];
  if (r.stopCats.length) parts.push('■ ' + r.stopCats.map(name).join(', '));
  if (r.startCats.length) parts.push('▶ ' + r.startCats.map(name).join(', '));
  if (r.alarmId && state.alarms[r.alarmId] && !state.alarms[r.alarmId].archived) {
    parts.push('⏰ ' + (state.alarms[r.alarmId].name || fmtDurShort(state.alarms[r.alarmId].durationSec)));
  }
  return parts.join(' · ') || 'no actions';
};
const weightsSummary = w => {
  const monSatSame = w.slice(0, 6).every(x => Math.abs(x - w[0]) < 1e-6);
  if (monSatSame) return `Mon–Sat ${fmtW(w[0])} · Sun ${fmtW(w[6])}`;
  return DAYS.map((d, i) => `${d} ${fmtW(w[i])}`).join(' · ');
};
const fmtMin = m => {
  const c = Math.max(0, Math.min(1440, Math.round(m)));
  return `${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`;
};
const parseTimeMin = str => {
  const m = String(str || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = +m[1], mm = +m[2];
  if (hh > 24 || mm > 59 || (hh === 24 && mm > 0)) return null;
  return hh * 60 + mm;
};
const pauseWindowLabel = cfg => !cfg || !cfg.enabled
  ? 'disabled'
  : `${cfg.days.length === 7 ? 'every day' : (cfg.days.length ? cfg.days.map(i => DAYS[i]).join(', ') : 'no days')} ${cfg.allDay ? 'all day' : `${fmtMin(cfg.startMin)}–${fmtMin(cfg.endMin)}`}`;
const eqDaysText = s => s.isThisWeek
  ? (s.weightLeft > 0 ? `${s.daysLeft}d (${fmtW(s.weightLeft)} eq-days)` : '0 eq-days left')
  : s.isFuture ? `${s.daysLeft}d (${fmtW(s.weightLeft)} eq-days)` : 'week ended';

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
  else {
    const fired = alarmsForEvent(action, cat);
    fired.forEach(a => launchAlarm(a));
    const extra = fired.length ? ` · ⏰ ${fired.map(a => a.name || fmtDurShort(a.durationSec)).join(', ')}` : '';
    toast(`${action === 'start' ? '▶' : '■'} ${name(cat)} ${action === 'start' ? 'started' : 'stopped'}${extra}`, 'Undo', undo);
  }
}

// Run stop + configured auto-triggered stop/start timers & alarms without cascading loops.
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

  // Trigger linked rule alarms + direct stop-trigger alarms for cat (deduped).
  const firedIds = new Set();
  matched.forEach(r => {
    if (r.alarmId && state.alarms[r.alarmId] && !state.alarms[r.alarmId].archived && !firedIds.has(r.alarmId)) {
      firedIds.add(r.alarmId);
      const a = state.alarms[r.alarmId];
      launchAlarm(a);
      msgs.push(`⏰ ${a.name || fmtDurShort(a.durationSec)}`);
    }
  });
  if (cat !== '*') {
    alarmsForEvent('stop', cat).forEach(a => {
      if (firedIds.has(a.id)) return;
      firedIds.add(a.id);
      launchAlarm(a);
      msgs.push(`⏰ ${a.name || fmtDurShort(a.durationSec)}`);
    });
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

function statusPill(r, s) {
  if (s.isPast) {
    return r.left > SEC_EPS
      ? { text: 'short', cls: 'bad' }
      : { text: 'met', cls: 'ok' };
  }
  if (r.left <= SEC_EPS && (r.target + r.carry) > 0) return { text: 'met', cls: 'ok' };
  if (s.isThisWeek && r.startPacePerUnit != null && r.basePerUnit != null) {
    const diff = r.startPacePerUnit - r.basePerUnit;
    if (diff > SEC_EPS) return { text: 'behind', cls: 'warn' };
    if (diff < -SEC_EPS) return { text: 'ahead', cls: 'ok' };
    return { text: 'on plan', cls: 'ok' };
  }
  return { text: r.kind, cls: '' };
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
    const alarmDefs = liveAlarms();
    const runningList = Object.values(state.running);
    const running = runningList.map(r => {
      const presetBtns = rules.filter(x => x.cat === r.cat && (x.autoOnStop || x.showButton));
      const hint = presetBtns.length
        ? `<div class="mute">${presetBtns.map(q => esc(`${q.name || 'Preset'}: ${ruleSummary(q)}`)).join(' · ')}</div>`
        : '';
      const stopBtns = `<button class="primary" data-do="stopOnly" data-cat="${esc(r.cat)}">Stop</button>`;
      const extraBtns = presetBtns.map(q =>
        `<button class="small" data-do="runRule" data-id="${esc(q.id)}" title="${esc(ruleSummary(q))}">${esc(q.name || 'Stop → ' + ruleSummary(q))}</button>`
      ).join('');
      return `<div class="card">
        <div class="row">
          <div><b>${esc(name(r.cat))}</b><div class="mute">since ${clock(r.start)} · ${esc(r.device)}</div>${hint}</div>
          <span class="clock num" data-since="${r.start}">${elapsed(Date.now() - r.start)}</span>
        </div>
        <div class="btn-row">${stopBtns}${extraBtns}</div>
      </div>`;
    }).join('');
    const stopAllBtns = runningList.length ? rules.filter(x => x.cat === '*' && (x.autoOnStop || x.showButton)).map(q =>
      `<button class="small" data-do="runRule" data-id="${esc(q.id)}" title="${esc(ruleSummary(q))}">${esc(q.name || 'Stop all · ' + ruleSummary(q))}</button>`
    ).join('') : '';

    const activeAlarmsHtml = activeAlarms.map(a => {
      const remMs = a.endsAt - Date.now();
      const total = Math.max(1000, a.durationSec * 1000);
      const pct = a.ringing ? 100 : Math.min(100, Math.max(0, (total - remMs) / total * 100));
      return `<div class="card alarm-card${a.ringing ? ' ringing' : ''}">
        <div class="row">
          <div><b>${a.ringing ? '🔔 ' : '⏰ '}${esc(a.name)}</b><div class="mute">${a.snoozeCount ? `snoozed ${a.snoozeCount}×` : `target ${fmtDurShort(a.durationSec)}`}</div></div>
          <span class="clock num" data-alarm-rem="${esc(a.instanceId)}">${a.ringing ? 'RINGING +' + fmtCountdown(Date.now() - a.endsAt) : fmtCountdown(Math.max(0, remMs))}</span>
        </div>
        <div class="bar alarm-bar"><i data-alarm-bar="${esc(a.instanceId)}" style="width:${pct}%"></i></div>
        <div class="btn-row">
          <button class="small" data-do="snoozeAlarm" data-id="${esc(a.instanceId)}">Snooze ${fmtDurShort(a.snoozeSec)}</button>
          <button class="small" data-do="extendAlarm" data-id="${esc(a.instanceId)}" data-sec="60">+1m</button>
          <button class="small${a.ringing ? ' danger' : ''}" data-do="dismissAlarm" data-id="${esc(a.instanceId)}">${a.ringing ? 'Dismiss' : 'Cancel'}</button>
        </div>
      </div>`;
    }).join('');
    const alarmStartBtns = alarmDefs.map(a =>
      `<button class="small" data-do="startAlarm" data-id="${esc(a.id)}">⏰ ${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</button>`
    ).join('');
    const quickAlarmOpen = openDetails.has('home-quick-alarm') ? ' open' : '';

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
      ${activeAlarmsHtml || alarmStartBtns ? `<h2>Alarms</h2>${activeAlarmsHtml}${alarmStartBtns ? `<div class="btn-row" style="margin-bottom:8px">${alarmStartBtns}</div>` : ''}` : `<h2>Alarms</h2>`}
      <details class="card" style="margin-top:0;border-top:1px solid var(--line)" data-detail="home-quick-alarm"${quickAlarmOpen}>
        <summary>Quick countdown alarm</summary>
        <form data-form="quickAlarm" style="margin-top:8px">
          <input name="name" placeholder="Label (optional)" maxlength="32" style="flex:1;min-width:120px">
          <input name="minutes" type="number" step="any" min="0.1" max="1440" value="25" style="width:76px" required>
          <span class="mute">min</span>
          <button class="primary small">Start alarm</button>
        </form>
      </details>
      ${recent.length ? `<h2>Recent</h2><div class="btn-row" style="margin-top:0">${recent.map(c => `<button data-do="start" data-cat="${esc(c)}">${esc(name(c))}</button>`).join('')}</div>` : ''}
      <h2>Start</h2>${buttons ? `<div class="grid">${buttons}</div>` : `<div class="card">No categories yet. If you have synced before on another device, set up sync in Settings first.
      <p><button class="primary" data-do="defaults">Add my usual categories</button></p></div>`}
      <h2>Today's taps</h2><div class="card">${log || '<span class="mute">None.</span>'}</div>`;
  },
  History() {
    const all = liveCats();
    const filtered = state.sessions
      .filter(s => !historyCat || matches(s.cat, historyCat))
      .sort((a, b) => b.start - a.start);
    const shown = filtered.slice(0, historyLimit);
    const days = {};
    shown.forEach(s => (days[dateOf(s.start)] = days[dateOf(s.start)] || []).push(s));
    const filterBar = `<div class="row" style="margin-top:14px">
      <select id="hist-filter" style="flex:1">
        <option value="">All categories (${state.sessions.length})</option>
        ${all.map(c => `<option value="${esc(c)}"${historyCat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}
      </select>
    </div>`;
    const listHtml = Object.entries(days).map(([d, list]) => `<h2>${d}</h2>` + list.map(s => `<div class="card row">
      <div><b>${esc(name(s.cat))}</b>${s.mult < 0 ? ' (subtracts)' : ''}<div class="mute num">${clock(s.start)}–${s.end == null ? 'running' : clock(s.end)} · ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}</div></div>
      <button data-do="edit" data-id="${esc(s.id)}">Edit</button></div>`).join('')).join('');
    const moreBtn = filtered.length > shown.length
      ? `<p><button data-do="moreHistory" style="width:100%">Show more (${filtered.length - shown.length} older)</button></p>`
      : '';
    return filterBar + (listHtml || '<p class="mute" style="margin-top:12px">No sessions match.</p>') + moreBtn;
  },
  Summary() {
    const now = Date.now(), week = weekOf(now) + weekShift * 7;
    const s = buildSummaryCache(now, week), t = s.total;
    const eqDaysLabel = eqDaysText(s);
    const trend = items => {
      const v = Array.from({ length: 12 }, (_, i) => Math.max(0, hoursInWeek(s.intervals, items, week - (11 - i) * 7)));
      const max = Math.max(...v, 1);
      return `<div class="mute" style="margin-top:8px">12-week trend</div><div class="spark" title="12 weeks">${v.map(h => `<i style="height:${h / max * 100}%" title="${hours(h)}"></i>`).join('')}</div>`;
    };
    const renderCard = (r, isTotal) => {
      const rawKey = isTotal ? '__total__' : r.key;
      const m = renderSummaryMetrics(r, s);
      const pill = statusPill(Object.assign({ kind: 'total' }, r), s);
      const k = esc(rawKey);
      const id = `sum:${rawKey}`;
      const isOpen = openDetails.has(id) ? ' open' : '';
      const pdText = r.perDay != null ? `${hours(r.perDay)}/eq` : '—';
      const title = isTotal ? 'All categories' : esc(keyName(r.key));
      const carryNote = r.carry ? ` <span class="mute">(${isTotal ? 'incl. ' : '+'}${hours(r.carry)} carried)</span>` : '';
      return `<details class="card sum-card" data-detail="${esc(id)}"${isOpen}>
        <summary>
          <div class="row">
            <b class="chev">${title}</b>
            <span class="pill ${pill.cls}" data-live="${k}:pill">${esc(pill.text)}</span>
          </div>
          <div class="bar"><i data-live="${k}:bar" style="width:${m.pct}%"></i></div>
          <div class="num" style="font-size:14px">
            <span data-live="${k}:done">${hours(r.done)}</span> / ${hours(m.totalGoal)}${carryNote}
            · <b data-live="${k}:left">${hours(r.left)}</b> left
          </div>
          <div class="mute num" style="font-size:13px;margin-top:2px">
            <b data-live="${k}:pd">${pdText}</b> · <span data-live="${k}:eqdays">${esc(eqDaysLabel)}</span>
          </div>
        </summary>
        <div class="sum-body">
          ${m.todayBlock}
          ${dayTable(r, rawKey)}
          ${isTotal ? '' : trend(r.items)}
        </div>
      </details>`;
    };
    const anyCollapsed = !openDetails.has('sum:__total__') || s.rows.some(r => !openDetails.has(`sum:${r.key}`));
    const targetedKeys = new Set(s.rows.map(r => r.key));
    const untargetedTops = liveCats().filter(c => !c.includes('.') && !targetedKeys.has(c));
    const untargetedNote = untargetedTops.length
      ? `<p class="mute">Not counted in All categories (no weekly target): ${esc(untargetedTops.map(name).join(', '))}.</p>`
      : '';
    const from = dayStart(dayIndex(now)), bars = s.intervals.filter(v => v.mult > 0 && v.end > from && v.start < from + DAY_MS)
      .map(v => `<i style="left:${Math.max(0, v.start - from) / DAY_MS * 100}%;width:${(Math.min(v.end, from + DAY_MS) - Math.max(v.start, from)) / DAY_MS * 100}%" title="${esc(name(v.cat))} (${clock(v.start)}–${clock(v.end)})"></i>`).join('');
    return `<div class="row" style="margin-top:14px"><button data-do="week" data-n="-1">◀</button><b>Week of ${weekLabel(week)}</b><button data-do="week" data-n="1">▶</button></div>
      <p class="mute num"><span data-live="__asof">As of ${clock(now)}</span> · Weights: ${esc(weightsSummary(s.weights))} (${fmtW(s.weekWeight)} eq)</p>
      ${renderCard(t, true)}
      ${s.rows.length ? `<div class="row" style="margin:14px 0 8px"><h2 style="margin:0">Categories</h2><button class="small" data-do="${anyCollapsed ? 'expandAllSum' : 'collapseAllSum'}">${anyCollapsed ? 'Expand all' : 'Collapse all'}</button></div>` : ''}
      ${s.rows.map(r => renderCard(r, false)).join('') || '<p class="mute">No targets for this week. Add them under Plan.</p>'}
      ${untargetedNote}
      <h2>Today, 00–24</h2><div class="timeline">${bars}</div>`;
  },
  Plan() {
    const all = liveCats(), tops = all.filter(c => !c.includes('.'));
    const week = weekOf(Date.now());
    const combos = Object.values(state.combos).filter(c => !c.archived);
    const rules = liveStopRules();
    const alarmDefs = liveAlarms();
    const keys = all.concat(combos.map(c => 'combo:' + c.id));
    const curW = weightsFor(state.weights, week);
    const wSum = curW.reduce((a, b) => a + b, 0);
    const curPause = pauseCfgFor(state, week);
    const pauseTargets = [...new Set(all.concat(curPause.targetCat ? [curPause.targetCat] : []))];
    const targets = keys.filter(k => targetFor(state.targets[k], week) != null)
      .map(k => `<div class="row"><span>${esc(keyName(k))}</span><span class="num">${targetFor(state.targets[k], week)}h (${hours(targetFor(state.targets[k], week))}) / week</span></div>`).join('');
    return `<h2>Groups and subgroups</h2>
      ${all.map(c => {
        const sibs = siblingsOf(c, all);
        const idx = sibs.indexOf(c);
        const depth = c.split('.').length - 1;
        return `<div class="card cat-row" style="margin-left:${depth * 18}px">
          <span class="cat-main"><b>${esc(name(c))}</b>
          <div class="mute">${esc(c)}${(() => {
            const pf = state.cats[c].pausesWork;
            if (matches(c, curPause.targetCat)) return '';
            if (pf === true) return ` · pauses ${esc(curPause.targetCat)}${curPause.enabled ? '' : ' (off)'}`;
            if (pf == null && curPause.defaultPauses) return ` · pauses ${esc(curPause.targetCat)} (${curPause.enabled ? 'default' : 'off'})`;
            return '';
          })()}${state.cats[c].carry ? ' · carries over' : ''}</div></span>
          <span class="cat-actions">
            <button class="icon-btn" data-do="moveCatOrder" data-cat="${esc(c)}" data-dir="-1" title="Move up"${idx === 0 ? ' disabled' : ''}>↑</button>
            <button class="icon-btn" data-do="moveCatOrder" data-cat="${esc(c)}" data-dir="1" title="Move down"${idx === sibs.length - 1 ? ' disabled' : ''}>↓</button>
            <button class="small" data-do="cat" data-cat="${esc(c)}">Edit / Move</button>
          </span>
        </div>`;
      }).join('')}
      <form data-form="cat" class="card"><input name="label" placeholder="New name" required maxlength="40">
      <select name="parent"><option value="">as a group</option>${options(all, c => 'under ' + name(c))}</select><button class="primary">Add</button></form>
      <h2>Day weights (Mon–Sun)</h2>
      <form data-form="weights" class="card">
        <div class="day-grid">${DAYS.map((d, i) => `<label>${d}<input name="w${i}" type="number" step="0.05" min="0" max="10" value="${curW[i]}" required></label>`).join('')}</div>
        <div class="btn-row" style="width:100%"><button class="primary">Save weights</button><button type="button" data-do="resetWeights">Reset Mon–Sat 1, Sun 0.5</button></div>
        <span class="mute">Total: ${fmtW(wSum)} day-equivalents. Applies from week of ${weekLabel(week)} until changed. Set a day to 0 for a rest day.</span>
      </form>
      <h2>Auto-pause rule</h2>
      <form data-form="pauseCfg" class="card">
        <label class="chk" style="width:100%"><input type="checkbox" name="enabled"${curPause.enabled ? ' checked' : ''}> Enable auto-pause</label>
        <label class="field">Paused category<select name="targetCat">${pauseTargets.map(c => `<option value="${esc(c)}"${c === curPause.targetCat ? ' selected' : ''}>${esc(name(c))} (${esc(c)})</option>`).join('')}</select></label>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Days active:</div>${DAYS.map((d, i) => `<label class="chk"><input type="checkbox" name="days" value="${i}"${curPause.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}</div>
        <label class="chk" style="width:100%"><input type="checkbox" name="allDay"${curPause.allDay ? ' checked' : ''}> All day (00:00–24:00)</label>
        <div class="split-dt">
          <label class="field">Start<input name="startTime" type="time" value="${fmtMin(curPause.startMin)}"${curPause.allDay ? ' disabled' : ''}></label>
          <label class="field">End<input name="endTime" type="time" value="${fmtMin(Math.min(1440, curPause.endMin)) === '24:00' ? '23:59' : fmtMin(curPause.endMin)}"${curPause.allDay ? ' disabled' : ''}></label>
        </div>
        <label class="chk" style="width:100%"><input type="checkbox" name="defaultPauses"${curPause.defaultPauses ? ' checked' : ''}> Pause target by default for categories without an explicit setting</label>
        <label class="field">Apply scope<select name="scope">
          <option value="week">From week of ${weekLabel(week)} onward</option>
          <option value="all">Apply to all history</option>
        </select></label>
        <div class="btn-row" style="width:100%">
          <button class="primary">Save rule</button>
          <button type="button" data-do="resetPauseCfg">Reset Mon–Fri 09–18</button>
        </div>
        <span class="mute">Active rule: ${esc(curPause.enabled ? `subtracts from ${name(curPause.targetCat)} · ${pauseWindowLabel(curPause)}` : 'disabled')}.</span>
      </form>
      <h2>Weekly targets</h2><div class="card">${targets || '<span class="mute">None yet.</span>'}</div>
      <form data-form="target" class="card"><select name="key">${options(keys, keyName)}</select>
      <input name="hours" type="number" step="any" min="0" max="168" placeholder="hours" required><button class="primary">Set</button>
      <span class="mute">Applies from this week until changed. 0 removes it.</span></form>
      <h2>Carried into this week</h2><form data-form="carry" class="card"><select name="key">${options(tops, name)}</select>
      <input name="hours" type="number" step="any" placeholder="hours" required><button>Override</button>
      <span class="mute">Use this for sick days, holidays or a starting balance.</span></form>
      <h2>Countdown alarms</h2>
      ${alarmDefs.map(a => `<div class="card row"><div><b>⏰ ${esc(a.name || fmtDurShort(a.durationSec))}</b>
        <div class="mute">${esc(alarmSummary(a))} · snooze ${fmtDurShort(a.snoozeSec)}</div></div>
        <div class="btn-row" style="margin-top:0">
          <button class="small" data-do="startAlarm" data-id="${esc(a.id)}">Start</button>
          <button class="small" data-do="editAlarm" data-id="${esc(a.id)}">Edit</button>
          <button class="small" data-do="dropAlarm" data-id="${esc(a.id)}">Remove</button>
        </div></div>`).join('')}
      <form data-form="alarm" class="card">
        <input name="name" placeholder="Alarm label (e.g. Focus sprint)" maxlength="40" required style="width:100%">
        <label class="field" style="width:calc(50% - 4px)">Minutes<input name="minutes" type="number" min="0" max="1440" value="25" required></label>
        <label class="field" style="width:calc(50% - 4px)">Seconds<input name="seconds" type="number" min="0" max="59" value="0" required></label>
        <label class="field" style="width:calc(50% - 4px)">Snooze (min)<input name="snoozeMin" type="number" step="any" min="0.5" max="120" value="5" required></label>
        <label class="field" style="width:calc(50% - 4px)">Auto-fire<select name="triggerOn">
          <option value="manual">Manual / Stop rule only</option>
          <option value="start">When starting timer</option>
          <option value="stop">When stopping timer</option>
        </select></label>
        <label class="field">Matching timer (if Auto-fire)<select name="cat"><option value="*">Any timer (*)</option>${options(all, name)}</select></label>
        <label class="chk"><input type="checkbox" name="sound" checked> Sound chime</label>
        <label class="chk"><input type="checkbox" name="vibrate" checked> Vibrate</label>
        <div class="btn-row" style="width:100%">
          <button class="primary">Add alarm</button>
          <button type="button" class="small" data-do="testSound">Test sound</button>
          ${'Notification' in window && Notification.permission !== 'granted' ? '<button type="button" class="small" data-do="reqNotify">Enable notifications</button>' : ''}
        </div>
      </form>
      <h2>Stop triggers</h2>
      ${rules.map(r => `<div class="card row"><div><b>${esc(r.name || (r.cat === '*' ? 'Stop all' : name(r.cat)))}</b>
      <div class="mute">On stop <b>${esc(r.cat === '*' ? 'all running' : name(r.cat))}</b> → ${esc(ruleSummary(r))}
      ${r.autoOnStop ? ' · auto on Stop' : ''}${r.showButton ? ' · quick button' : ''}</div></div>
      <div class="btn-row" style="margin-top:0"><button class="small" data-do="editRule" data-id="${esc(r.id)}">Edit</button><button class="small" data-do="dropRule" data-id="${esc(r.id)}">Remove</button></div></div>`).join('')}
      <form data-form="stopRule" class="card">
        <input name="name" placeholder="Label (optional)" maxlength="40" style="width:100%">
        <label style="width:100%">When stopping <select name="cat"><option value="*">All running timers (*)</option>${options(all, name)}</select></label>
        <div style="width:100%"><div class="mute">Also stop:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div>
        <div style="width:100%"><div class="mute">Auto-start:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div>
        <label class="field">Start alarm<select name="alarmId"><option value="">None</option>${alarmDefs.map(a => `<option value="${esc(a.id)}">${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</option>`).join('')}</select></label>
        <label class="chk"><input type="checkbox" name="autoOnStop" checked> Show as named stop button on Home (Stop stays stop-only)</label>
        <label class="chk"><input type="checkbox" name="showButton" checked> Show quick button on Home</label>
        <button class="primary">Add trigger</button>
        <span class="mute">Auto-triggered actions do not chain into other stop triggers (prevents loops). Starting a pausing timer during ${esc(pauseWindowLabel(curPause))} still subtracts from ${esc(name(curPause.targetCat))}.</span>
      </form>
      <h2>Combinations</h2>
      ${combos.map(c => `<div class="card row"><span><b>${esc(c.name)}</b> <span class="mute">${esc(c.items.map(name).join(' + '))}</span></span>
      <button data-do="dropCombo" data-id="${esc(c.id)}">Remove</button></div>`).join('')}
      <form data-form="combo" class="card"><input name="name" placeholder="Combination name" required maxlength="40">
      ${all.map(c => `<label class="chk"><input type="checkbox" name="items" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}
      <button class="primary">Create</button></form>`;
  },
  Settings() {
    const pStatus = storageInfo.persisted === true
      ? '<span class="okText">Persistent storage granted (protected from routine eviction)</span>'
      : storageInfo.persisted === false
        ? '<span class="warnText">Best-effort storage (browser may evict if disk is low)</span>'
        : '<span class="mute">Status unknown on this browser</span>';
    const estLine = storageInfo.usage != null
      ? `<div class="mute">Used: ${fmtBytes(storageInfo.usage)}${storageInfo.quota ? ' of ' + fmtBytes(storageInfo.quota) : ''}</div>`
      : '';
    return `<h2>Sync</h2><form data-form="settings" class="card">
      <input name="url" type="url" placeholder="Apps Script web app URL" value="${esc(conf('url'))}" style="width:100%">
      <input name="key" type="password" placeholder="Secret key" value="${esc(conf('key'))}">
      <input name="device" placeholder="Device name (iphone, mac…)" value="${esc(conf('device'))}" maxlength="20">
      <button class="primary">Save</button></form>
      <h2>Storage protection</h2>
      <div class="card">
        <div>${pStatus}</div>
        ${estLine}
        <div class="btn-row">
          <button data-do="reqPersist">Request persistent storage</button>
        </div>
        <p class="mute" style="margin:8px 0 0">On iPhone/Safari, installing to the Home Screen and syncing regularly protects your history from browser cleanup.</p>
      </div>
      <h2>Backup &amp; restore (JSON)</h2>
      <div class="card">
        <p class="mute" style="margin:0 0 8px">${events.length} events on this device, ${events.filter(e => e.pending).length} waiting to sync.</p>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" data-do="export">Export backup (JSON)</button>
        </div>
        <form data-form="restore" style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px">
          <label class="field">Restore from JSON file<input name="file" type="file" accept="application/json,.json" required></label>
          <label class="field">Mode<select name="mode">
            <option value="merge">Merge (add missing events, safe)</option>
            <option value="replace">Replace all local events</option>
          </select></label>
          <button class="small">Restore backup</button>
          <span class="mute">Accepts v3/v4 backup JSON and legacy event-array exports. Secret sync key is never included in backups.</span>
        </form>
      </div>`;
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
    set(key, 'pd', r.perDay != null ? `${hours(r.perDay)}/eq` : '—');
    set(key, 'eqdays', eqDaysText(s));
    set(key, 'sp', `${hours(r.startPacePerUnit)}/eq`);
    const p = paceDeltaText(r.startPacePerUnit, r.basePerUnit);
    const spd = document.querySelector(`[data-live="${key}:spd"]`);
    if (spd) { spd.textContent = ` · ${p.text}`; spd.className = p.cls; }
    const pill = statusPill(Object.assign({ kind: 'total' }, r), s);
    const pel = document.querySelector(`[data-live="${key}:pill"]`);
    if (pel) { pel.textContent = pill.text; pel.className = `pill ${pill.cls}`; }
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
  if (!(document.activeElement && document.activeElement.closest('#view form'))) render();
  paintSync();
  paintRingBanner();
}
function render() {
  $('#view').innerHTML = screens[tab]();
  $('#nav').innerHTML = Object.keys(screens).map(t => `<button data-tab="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('');
  updateAlarmsLive();
}

function dialog(html) {
  const d = $('#dialog');
  d.innerHTML = html + '<p style="margin-bottom:0"><button data-do="close">Close</button></p>';
  d.showModal();
}

function updateEditSessionPreview() {
  const f = document.querySelector('form[data-form="editSession"]');
  const el = document.querySelector('#edit-dur-preview');
  if (!f || !el) return;
  const s = parseWibDateTime(f.startDate.value, f.startTime.value);
  const e = parseWibDateTime(f.endDate.value, f.endTime.value);
  if (!isFinite(s) || s == null) { el.textContent = 'Invalid start'; el.className = 'badText num'; return; }
  if (e != null && !isFinite(e)) { el.textContent = 'Invalid end'; el.className = 'badText num'; return; }
  if (e != null && e < s) { el.textContent = 'End is before start'; el.className = 'badText num'; return; }
  const dur = ((e == null ? Date.now() : e) - s) / 3600000;
  el.textContent = `Duration: ${hours(dur)}${e == null ? ' (running)' : ''}`;
  el.className = 'mute num';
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
  startAlarm: b => {
    unlockAudio();
    const a = state.alarms[b.dataset.id];
    if (a && !a.archived) {
      launchAlarm(a, { allowDuplicate: true });
      toast(`⏰ Started ${a.name || fmtDurShort(a.durationSec)} (${fmtDurShort(a.durationSec)})`);
    }
  },
  snoozeAlarm: b => snoozeAlarm(b.dataset.id),
  extendAlarm: b => extendAlarm(b.dataset.id, +b.dataset.sec || 60),
  dismissAlarm: b => dismissAlarm(b.dataset.id),
  testSound: () => { unlockAudio(); playChime(); triggerVibrate(); toast('Chime played.'); },
  reqNotify: async () => {
    try {
      const p = await Notification.requestPermission();
      toast('Notifications: ' + p);
      render();
    } catch (_) { toast('Notifications not supported here.'); }
  },
  close: () => { pendingRestore = null; },
  week: b => { weekShift += +b.dataset.n; render(); },
  expandAllSum: () => {
    openDetails.add('sum:__total__');
    if (summaryCache) summaryCache.full.rows.forEach(r => openDetails.add(`sum:${r.key}`));
    render();
  },
  collapseAllSum: () => {
    openDetails.delete('sum:__total__');
    if (summaryCache) summaryCache.full.rows.forEach(r => openDetails.delete(`sum:${r.key}`));
    render();
  },
  moreHistory: () => { historyLimit += 150; render(); },
  defaults: async () => {
    for (const c of DEFAULTS) await record('cat', c, { pausesWork: c !== 'work', carry: c === 'work' || c === 'cari-kerja' }, { batch: true });
    refresh(); sync();
  },
  resetWeights: () => {
    if (document.activeElement) document.activeElement.blur();
    return record('weights', '', { week: weekOf(Date.now()), weights: DEFAULT_WEIGHTS.slice() });
  },
  resetPauseCfg: () => {
    if (document.activeElement) document.activeElement.blur();
    return record('pause_cfg', '', Object.assign({}, DEFAULT_PAUSE_CFG, { week: weekOf(Date.now()) }));
  },
  moveCatOrder: b => {
    const target = b.dataset.cat, dir = +b.dataset.dir;
    const all = liveCats();
    const sibs = siblingsOf(target, all);
    const i = sibs.indexOf(target), j = i + dir;
    if (i < 0 || j < 0 || j >= sibs.length) return;
    const swapped = sibs.slice();
    const tmp = swapped[i]; swapped[i] = swapped[j]; swapped[j] = tmp;
    const orders = {};
    swapped.forEach((p, idx) => { orders[p] = idx * 10; });
    record('cat_order', '', { orders });
  },
  cat: b => {
    const c = state.cats[b.dataset.cat];
    if (!c) return;
    const dot = c.path.lastIndexOf('.');
    const curParent = dot < 0 ? '' : c.path.slice(0, dot);
    const curSlug = dot < 0 ? c.path : c.path.slice(dot + 1);
    const validParents = liveCats().filter(p => !matches(p, c.path));
    const curPause = pauseCfgFor(state, weekOf(Date.now()));
    const pauseChk = c.pausesWork === true || (c.pausesWork == null && curPause.defaultPauses);
    dialog(`<b>Edit / Move category</b>
      <form data-form="editCat" data-cat="${esc(c.path)}" style="margin-top:8px">
        <label class="field">Label<input name="label" value="${esc(c.label || curSlug)}" maxlength="40" required></label>
        <label class="field">Parent group (moving migrates history, targets &amp; rules)<select name="parent">
          <option value=""${curParent === '' ? ' selected' : ''}>Top level (group)</option>
          ${validParents.map(p => `<option value="${esc(p)}"${p === curParent ? ' selected' : ''}>under ${esc(name(p))}</option>`).join('')}
        </select></label>
        <label class="field">Slug / ID path segment<input name="slug" value="${esc(curSlug)}" maxlength="40" pattern="[a-z0-9-]+" required></label>
        <label class="chk"><input type="checkbox" name="pausesWork"${pauseChk ? ' checked' : ''}> Pauses ${esc(name(curPause.targetCat))} (${esc(pauseWindowLabel(curPause))})</label>
        <label class="chk" id="cat-carry-wrap"${curParent ? ' style="display:none"' : ''}><input type="checkbox" name="carry"${c.carry ? ' checked' : ''}> Carry unfinished hours over</label>
        <label class="chk"><input type="checkbox" name="archived"> Archive (history is kept)</label>
        <button class="primary">Save</button>
      </form>
      <div class="mute" style="margin-top:6px">If you move or rename the path slug, paste updated <code>logic.js</code> into Apps Script <code>Logic.gs</code> so the Sheet summary matches.</div>`);
  },
  editAlarm: b => {
    const a = state.alarms[b.dataset.id];
    if (!a) return;
    const all = liveCats();
    const mins = Math.floor(a.durationSec / 60), secs = a.durationSec % 60;
    dialog(`<b>Edit alarm</b><form data-form="editAlarm" data-id="${esc(a.id)}" style="margin-top:8px">
      <input name="name" value="${esc(a.name)}" placeholder="Alarm label" maxlength="40" required style="width:100%">
      <label class="field" style="width:calc(50% - 4px)">Minutes<input name="minutes" type="number" min="0" max="1440" value="${mins}" required></label>
      <label class="field" style="width:calc(50% - 4px)">Seconds<input name="seconds" type="number" min="0" max="59" value="${secs}" required></label>
      <label class="field" style="width:calc(50% - 4px)">Snooze (min)<input name="snoozeMin" type="number" step="any" min="0.5" max="120" value="${Number((a.snoozeSec / 60).toFixed(2))}" required></label>
      <label class="field" style="width:calc(50% - 4px)">Auto-fire<select name="triggerOn">
        <option value="manual"${a.triggerOn === 'manual' ? ' selected' : ''}>Manual / Stop rule only</option>
        <option value="start"${a.triggerOn === 'start' ? ' selected' : ''}>When starting timer</option>
        <option value="stop"${a.triggerOn === 'stop' ? ' selected' : ''}>When stopping timer</option>
      </select></label>
      <label class="field">Matching timer<select name="cat"><option value="*"${a.cat === '*' ? ' selected' : ''}>Any timer (*)</option>
      ${all.map(c => `<option value="${esc(c)}"${a.cat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}</select></label>
      <label class="chk"><input type="checkbox" name="sound"${a.sound ? ' checked' : ''}> Sound chime</label>
      <label class="chk"><input type="checkbox" name="vibrate"${a.vibrate ? ' checked' : ''}> Vibrate</label>
      <button class="primary">Save</button></form>`);
  },
  dropAlarm: b => {
    const a = state.alarms[b.dataset.id];
    if (a) record('alarm', '', Object.assign({}, a, { archived: true }));
  },
  editRule: b => {
    const r = state.stopRules[b.dataset.id];
    if (!r) return;
    const all = liveCats();
    const alarmDefs = liveAlarms();
    dialog(`<b>Edit stop trigger</b><form data-form="editStopRule" data-id="${esc(r.id)}" style="margin-top:8px">
      <input name="name" value="${esc(r.name)}" placeholder="Label (optional)" maxlength="40" style="width:100%">
      <label style="width:100%">When stopping <select name="cat"><option value="*"${r.cat === '*' ? ' selected' : ''}>All running timers (*)</option>
      ${all.map(c => `<option value="${esc(c)}"${r.cat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}</select></label>
      <div style="width:100%"><div class="mute">Also stop:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"${r.stopCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div>
      <div style="width:100%"><div class="mute">Auto-start:</div>${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"${r.startCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div>
      <label class="field">Start alarm<select name="alarmId"><option value="">None</option>${alarmDefs.map(a => `<option value="${esc(a.id)}"${r.alarmId === a.id ? ' selected' : ''}>${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</option>`).join('')}</select></label>
      <label class="chk"><input type="checkbox" name="autoOnStop"${r.autoOnStop ? ' checked' : ''}> Show as named stop button on Home (Stop stays stop-only)</label>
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
    if (!s) return;
    dialog(`<b>${esc(name(s.cat))}</b>
      <form data-form="editSession" data-id="${esc(s.id)}" style="margin-top:8px">
        <div class="mute" style="width:100%">Start (Asia/Jakarta, HH:MM:SS)</div>
        <div class="split-dt">
          <input name="startDate" type="date" value="${dateOf(s.start)}" required>
          <input name="startTime" type="text" inputmode="numeric" placeholder="HH:MM:SS" value="${clock(s.start)}" required>
        </div>
        <div class="btn-row" style="margin-top:0;width:100%">
          <button type="button" class="small" data-fill-now="start">Set start to now</button>
        </div>
        <div class="mute" style="width:100%;margin-top:6px">End (leave empty if still running)</div>
        <div class="split-dt">
          <input name="endDate" type="date" value="${s.end == null ? '' : dateOf(s.end)}">
          <input name="endTime" type="text" inputmode="numeric" placeholder="HH:MM:SS" value="${s.end == null ? '' : clock(s.end)}">
        </div>
        <div class="btn-row" style="margin-top:0;width:100%">
          <button type="button" class="small" data-fill-now="end">Set end to now</button>
          <button type="button" class="small" data-clear-end="1">Clear (running)</button>
        </div>
        <div id="edit-dur-preview" class="mute num" style="width:100%;margin-top:4px">Duration: ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}${s.end == null ? ' (running)' : ''}</div>
        <div class="btn-row" style="width:100%">
          <button class="primary">Save</button>
          <button class="danger" name="del" value="1" formnovalidate>Delete session</button>
        </div>
      </form>`);
  },
  reqPersist: async () => {
    try {
      if (navigator.storage && navigator.storage.persist) {
        const ok = await navigator.storage.persist();
        await checkStorageStatus();
        render();
        toast(ok ? 'Persistent storage granted.' : 'Browser kept best-effort storage.');
      } else {
        toast('Persistent storage API unavailable.');
      }
    } catch (err) { toast('Error: ' + err.message); }
  },
  export: () => {
    const payload = {
      format: 'time-tracker-backup',
      version: 4,
      exportedAt: Date.now(),
      events: events.map(({ pending, ...e }) => e),
      activeAlarms,
      config: { device: conf('device') }
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    a.download = `time-tracker-backup-${dateOf(Date.now())}.json`;
    a.click();
    toast(`Exported ${events.length} events.`);
  },
  confirmRestore: async b => {
    const data = pendingRestore;
    pendingRestore = null;
    if (!data) return;
    if (data.mode === 'replace') {
      const cleaned = data.events.map(e => conf('url') ? Object.assign({}, e, { pending: 1 }) : e);
      await replaceAllEvents(cleaned);
      events = cleaned;
      if (conf('url')) { conf('cursor', 0); conf('lastSync', ''); }
      if (Array.isArray(data.activeAlarms)) { activeAlarms = data.activeAlarms; saveActiveAlarms(); }
      refresh(); sync();
      toast(`Restored ${cleaned.length} events (replaced local data).`);
    }
  }
};

let pendingRestore = null;

function validateEventsArray(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.id !== 'string' || !raw.id) return null;
    if (typeof raw.ts !== 'number' || !isFinite(raw.ts)) return null;
    if (typeof raw.action !== 'string' || !raw.action) return null;
    if (seen.has(raw.id)) continue;
    seen.add(raw.id);
    out.push({
      id: raw.id,
      ts: raw.ts,
      device: typeof raw.device === 'string' ? raw.device : 'backup',
      action: raw.action,
      cat: typeof raw.cat === 'string' ? raw.cat : '',
      data: raw.data && typeof raw.data === 'object' ? raw.data : {}
    });
  }
  return out;
}

const forms = {
  cat: (f, d) => {
    const slug = d.get('label').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const parent = d.get('parent'), path = parent ? parent + '.' + slug : slug;
    if (!slug) return toast('Use letters or numbers in the name.');
    if (state.cats[path] && !state.cats[path].archived) return toast('That name already exists.');
    return record('cat', path, { label: d.get('label').trim(), pausesWork: !matches(path, pauseCfgFor(state, weekOf(Date.now())).targetCat) });
  },
  editCat: async (f, d) => {
    const from = f.dataset.cat;
    const label = d.get('label').trim();
    const parent = (d.get('parent') || '').trim();
    const slug = String(d.get('slug') || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) return toast('Use lowercase letters, numbers, or dashes in slug.');
    const to = parent ? `${parent}.${slug}` : slug;
    const pausesWork = d.has('pausesWork');
    const carry = parent ? false : d.has('carry');
    const archived = d.has('archived');

    if (to === from) {
      return record('cat', from, { label, pausesWork, carry, archived });
    }
    if (matches(to, from)) return toast('Cannot move a category inside itself.');
    if (state.cats[to] && !state.cats[to].archived) return toast(`"${to}" already exists.`);

    const moveEv = await record('move_cat', '', { from, to, label, pausesWork, carry }, { batch: true });
    const ids = [moveEv.id];
    if (archived) {
      const archEv = await record('cat', to, { label, pausesWork, carry, archived: true }, { batch: true });
      ids.push(archEv.id);
    }
    refresh(); sync();
    toast(`Moved ${from} → ${to}`, 'Undo', () => undoBatch(ids));
  },
  weights: (f, d) => {
    const w = DAYS.map((_, i) => +d.get('w' + i));
    if (w.some(x => !isFinite(x) || x < 0)) return toast('Weights must be 0 or greater.');
    if (w.reduce((a, b) => a + b, 0) <= 0) return toast('At least one day weight must be > 0.');
    return record('weights', '', { week: weekOf(Date.now()), weights: w });
  },
  pauseCfg: (f, d) => {
    const enabled = d.has('enabled');
    const targetCat = String(d.get('targetCat') || '').trim() || 'work';
    const days = d.getAll('days').map(Number).filter(x => isFinite(x) && x >= 0 && x <= 6).sort((a, b) => a - b);
    const allDay = d.has('allDay');
    const curPause = pauseCfgFor(state, weekOf(Date.now()));
    const sMin = allDay ? 0 : (parseTimeMin(d.get('startTime')) ?? curPause.startMin);
    const eMin = allDay ? 1440 : (parseTimeMin(d.get('endTime')) ?? curPause.endMin);
    if (!allDay && eMin <= sMin) return toast('End time must be after start time.');
    const payload = {
      enabled, targetCat, days, allDay, startMin: sMin, endMin: eMin,
      defaultPauses: d.has('defaultPauses')
    };
    if (d.get('scope') === 'all') payload.allHistory = true;
    else payload.week = weekOf(Date.now());
    return record('pause_cfg', '', payload);
  },
  target: (f, d) => d.get('key') && record('target', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  carry: (f, d) => d.get('key') && record('carry', '', { key: d.get('key'), week: weekOf(Date.now()), hours: +d.get('hours') }),
  combo: (f, d) => d.getAll('items').length ? record('combo', '', { id: newId(), name: d.get('name').trim(), items: d.getAll('items') }) : toast('Pick at least one item.'),
  quickAlarm: (f, d) => {
    unlockAudio();
    const mins = +d.get('minutes');
    if (!isFinite(mins) || mins <= 0) return toast('Enter minutes > 0.');
    const lbl = d.get('name').trim() || `${Number(mins.toFixed(1))} min countdown`;
    launchAlarm({ id: '', name: lbl, durationSec: Math.round(mins * 60), snoozeSec: 300, sound: true, vibrate: true }, { allowDuplicate: true });
    toast(`⏰ Started ${lbl}`);
  },
  alarm: (f, d) => {
    const mins = Math.max(0, Math.floor(+d.get('minutes') || 0));
    const secs = Math.max(0, Math.floor(+d.get('seconds') || 0));
    const durationSec = mins * 60 + secs;
    if (durationSec <= 0) return toast('Duration must be at least 1 second.');
    const snoozeSec = Math.max(10, Math.round((+d.get('snoozeMin') || 5) * 60));
    return record('alarm', '', {
      id: newId(),
      name: d.get('name').trim(),
      durationSec,
      snoozeSec,
      triggerOn: d.get('triggerOn') || 'manual',
      cat: d.get('triggerOn') === 'manual' ? '' : (d.get('cat') || '*'),
      sound: d.has('sound'),
      vibrate: d.has('vibrate'),
      archived: false
    });
  },
  editAlarm: (f, d) => {
    const mins = Math.max(0, Math.floor(+d.get('minutes') || 0));
    const secs = Math.max(0, Math.floor(+d.get('seconds') || 0));
    const durationSec = mins * 60 + secs;
    if (durationSec <= 0) return toast('Duration must be at least 1 second.');
    const snoozeSec = Math.max(10, Math.round((+d.get('snoozeMin') || 5) * 60));
    return record('alarm', '', {
      id: f.dataset.id,
      name: d.get('name').trim(),
      durationSec,
      snoozeSec,
      triggerOn: d.get('triggerOn') || 'manual',
      cat: d.get('triggerOn') === 'manual' ? '' : (d.get('cat') || '*'),
      sound: d.has('sound'),
      vibrate: d.has('vibrate'),
      archived: false
    });
  },
  stopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats'), alarmId = d.get('alarmId') || '';
    if (!stopCats.length && !startCats.length && !alarmId) return toast('Pick at least one action or alarm.');
    return record('stop_rule', '', {
      id: newId(), name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, alarmId, autoOnStop: d.has('autoOnStop'), showButton: d.has('showButton'), archived: false
    });
  },
  editStopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats'), alarmId = d.get('alarmId') || '';
    if (!stopCats.length && !startCats.length && !alarmId) return toast('Pick at least one action or alarm.');
    return record('stop_rule', '', {
      id: f.dataset.id, name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, alarmId, autoOnStop: d.has('autoOnStop'), showButton: d.has('showButton'), archived: false
    });
  },
  editSession: async (f, d, button) => {
    const ref = f.dataset.id;
    if (button && button.name === 'del') {
      const e = await record('edit', '', { ref, deleted: true });
      toast('Session deleted.', 'Undo', () => record('void', '', { ref: e.id }));
      return;
    }
    const start = parseWibDateTime(d.get('startDate'), d.get('startTime'));
    const end = parseWibDateTime(d.get('endDate'), d.get('endTime'));
    if (start == null || !isFinite(start)) return toast('Invalid start date/time (use HH:MM:SS).');
    if (end != null && !isFinite(end)) return toast('Invalid end date/time (use HH:MM:SS).');
    if (end != null && end < start) return toast('End is before start.');
    const e = await record('edit', '', { ref, start, end });
    toast('Session updated.', 'Undo', () => record('void', '', { ref: e.id }));
  },
  settings: (f, d) => {
    if (d.get('url') !== conf('url')) { conf('cursor', 0); conf('lastSync', ''); }
    ['url', 'key', 'device'].forEach(k => conf(k, d.get(k).trim()));
    toast('Saved.'); sync();
  },
  restore: async (f, d) => {
    const file = d.get('file');
    const mode = d.get('mode') || 'merge';
    if (!file || !file.size || !file.text) return toast('Pick a backup JSON file.');
    let parsed;
    try { parsed = JSON.parse(await file.text()); }
    catch (_) { return toast('Invalid JSON file.'); }
    const rawEvents = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.events) ? parsed.events : null);
    const valid = validateEventsArray(rawEvents);
    if (!valid) return toast('Backup format not recognized.');
    if (mode === 'replace') {
      pendingRestore = { mode, events: valid, activeAlarms: parsed && parsed.activeAlarms };
      dialog(`<b>Replace all local data?</b>
        <p class="mute">This replaces <b>${events.length}</b> local events with <b>${valid.length}</b> events from the backup file.</p>
        <div class="btn-row"><button class="danger" data-do="confirmRestore">Replace now</button></div>`);
      return;
    }
    const existingIds = new Set(events.map(e => e.id));
    const added = valid.filter(e => !existingIds.has(e.id)).map(e => conf('url') ? Object.assign({}, e, { pending: 1 }) : e);
    if (!added.length) return toast('No new events found in backup.');
    await save(added);
    events = events.concat(added);
    refresh(); sync();
    toast(`Merged ${added.length} new event${added.length === 1 ? '' : 's'}.`);
  },
};

document.addEventListener('click', e => {
  unlockAudio();
  const fillBtn = e.target.closest('[data-fill-now]');
  if (fillBtn) {
    const f = fillBtn.closest('form');
    const now = Date.now();
    if (fillBtn.dataset.fillNow === 'start') {
      f.startDate.value = dateOf(now); f.startTime.value = clock(now);
    } else {
      f.endDate.value = dateOf(now); f.endTime.value = clock(now);
    }
    updateEditSessionPreview();
    return;
  }
  const clrBtn = e.target.closest('[data-clear-end]');
  if (clrBtn) {
    const f = clrBtn.closest('form');
    f.endDate.value = ''; f.endTime.value = '';
    updateEditSessionPreview();
    return;
  }
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'sync') return sync();
  if (b.dataset.tab) { tab = b.dataset.tab; weekShift = 0; return render(); }
  if (b.dataset.do) {
    if (b.closest('dialog')) $('#dialog').close();
    actions[b.dataset.do](b);
  }
});
document.addEventListener('change', e => {
  if (e.target.id === 'hist-filter') {
    historyCat = e.target.value;
    historyLimit = 150;
    render();
  }
  if (e.target.closest('form[data-form="editCat"]') && e.target.name === 'parent') {
    const wrap = $('#cat-carry-wrap');
    if (wrap) wrap.style.display = e.target.value ? 'none' : '';
  }
  if (e.target.closest('form[data-form="pauseCfg"]') && e.target.name === 'allDay') {
    const f = e.target.closest('form');
    if (f.startTime) f.startTime.disabled = e.target.checked;
    if (f.endTime) f.endTime.disabled = e.target.checked;
  }
  if (e.target.closest('form[data-form="editSession"]')) updateEditSessionPreview();
});
document.addEventListener('input', e => {
  if (e.target.closest('form[data-form="editSession"]')) updateEditSessionPreview();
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
  unlockAudio();
  const f = e.target, d = new FormData(f);
  if (document.activeElement) document.activeElement.blur();
  if (f.closest('dialog')) $('#dialog').close();
  forms[f.dataset.form](f, d, e.submitter);
});

setInterval(() => {
  document.querySelectorAll('[data-since]').forEach(el => { el.textContent = elapsed(Date.now() - el.dataset.since); });
  updateSummaryLive();
  checkAlarms();
}, 1000);
setInterval(sync, 60000);
addEventListener('online', sync);
addEventListener('offline', paintSync);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { refresh(); sync(); checkAlarms(); }
});

activeAlarms = loadActiveAlarms();
openDb().then(async () => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await checkStorageStatus();
  refresh(); sync(); checkAlarms();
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
