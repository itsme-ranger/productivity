'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const newId = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const conf = (k, v) => v === undefined ? localStorage.getItem(k) || '' : localStorage.setItem(k, v);
const DEFAULTS = ['work', 'cari-kerja', 'biz', 'sport', 'bersih2', 'belanja-penting', 'cari-kos', 'hp-storage', 'productivity', 'baca', 'killing-time'];
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SEC_EPS = 0.5 / 3600;
const BASE_TITLE = document.title || 'Time Tracker';
const DB_VERSION = 2;
const MAX_ROLLING_BACKUPS = 8;
const MAX_DAILY_BACKUPS = 7;
const AUTOBACKUP_DEBOUNCE_MS = 15000;
const AUTOBACKUP_MAX_WAIT_MS = 300000;
const BELL = '\u{1F514}';
const ALARM_ICON = '\u23F0';
const PLAY_ICON = '\u25B6';
const STOP_ICON = '\u25A0';

let db, events = [], state, tab = 'Home', weekShift = 0, planWeekShift = 0, syncError = '', syncing = false;
let historyCat = '', historyLimit = 150;
let openDetails = new Set();
let summaryCache = null;
let storageInfo = { persisted: null, usage: null, quota: null };
let activeAlarms = [];
let audioCtx = null;
let lastChimeAt = 0;
let pendingRestore = null;

// autobackup runtime state
let backupList = [];
let backupStatus = {
  enabled: true,
  opfsSupported: false,
  folderSupported: false,
  folderName: '',
  folderState: 'none', // none | granted | prompt | error
  lastBackupAt: 0,
  lastEventCount: 0,
  lastWhere: '',
  lastError: '',
  running: false
};
let backupDirHandle = null;
let backupDebounceTimer = null;
let backupFirstDirtyAt = 0;
let recoveryCandidate = null; // non-empty snapshot found when events store is empty

// ---------- storage (IndexedDB v2: events + backups + meta) ----------
const idb = req => new Promise((ok, fail) => { req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error); });
const txDone = tx => new Promise((ok, fail) => { tx.oncomplete = ok; tx.onerror = () => fail(tx.error); tx.onabort = () => fail(tx.error || new Error('aborted')); });

async function openDb() {
  const r = indexedDB.open('tracker', DB_VERSION);
  r.onupgradeneeded = () => {
    const d = r.result;
    if (!d.objectStoreNames.contains('events')) d.createObjectStore('events', { keyPath: 'id' });
    if (!d.objectStoreNames.contains('backups')) d.createObjectStore('backups', { keyPath: 'id' });
    if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'k' });
  };
  db = await idb(r);
  events = await idb(db.transaction('events').objectStore('events').getAll());
}

function save(list) {
  const t = db.transaction('events', 'readwrite');
  list.forEach(e => t.objectStore('events').put(e));
  return txDone(t);
}

function replaceAllEvents(list) {
  const t = db.transaction('events', 'readwrite');
  const store = t.objectStore('events');
  store.clear();
  list.forEach(e => store.put(e));
  return txDone(t);
}

async function metaGet(k) {
  if (!db || !db.objectStoreNames.contains('meta')) return null;
  try {
    const row = await idb(db.transaction('meta').objectStore('meta').get(k));
    return row ? row.v : null;
  } catch (_) { return null; }
}

async function metaSet(k, v) {
  if (!db || !db.objectStoreNames.contains('meta')) return;
  const t = db.transaction('meta', 'readwrite');
  t.objectStore('meta').put({ k, v });
  return txDone(t);
}

async function metaDel(k) {
  if (!db || !db.objectStoreNames.contains('meta')) return;
  const t = db.transaction('meta', 'readwrite');
  t.objectStore('meta').delete(k);
  return txDone(t);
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

// ---------- autobackup to persistent storage (IndexedDB + OPFS + optional folder) ----------
function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function buildBackupPayload() {
  const cleanEvents = events.map(({ pending, ...e }) => e);
  return {
    format: 'time-tracker-backup',
    version: 5,
    exportedAt: Date.now(),
    eventCount: cleanEvents.length,
    events: cleanEvents,
    activeAlarms,
    config: { device: conf('device') }
  };
}

function latestEventTs(list) {
  let m = 0;
  for (let i = 0; i < list.length; i++) if (list[i].ts > m) m = list[i].ts;
  return m;
}

async function getOpfsBackupDir() {
  if (!(navigator.storage && navigator.storage.getDirectory)) return null;
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('autobackup', { create: true });
}

async function writeOpfsFile(name, text) {
  const dir = await getOpfsBackupDir();
  if (!dir) return false;
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
  return true;
}

async function readOpfsFile(name) {
  const dir = await getOpfsBackupDir();
  if (!dir) return null;
  try {
    const fh = await dir.getFileHandle(name);
    const f = await fh.getFile();
    return await f.text();
  } catch (_) { return null; }
}

async function pruneOpfsDaily(dir) {
  if (!dir || !dir.entries) return;
  try {
    const dailies = [];
    for await (const [name] of dir.entries()) {
      if (/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) dailies.push(name);
    }
    dailies.sort();
    while (dailies.length > MAX_DAILY_BACKUPS) {
      const old = dailies.shift();
      await dir.removeEntry(old).catch(() => {});
    }
  } catch (_) {}
}

async function checkFolderPermission(request) {
  if (!backupDirHandle) { backupStatus.folderName = ''; backupStatus.folderState = 'none'; return false; }
  backupStatus.folderName = backupDirHandle.name || 'Linked folder';
  try {
    const opts = { mode: 'readwrite' };
    let perm = backupDirHandle.queryPermission ? await backupDirHandle.queryPermission(opts) : 'granted';
    if (perm !== 'granted' && request && backupDirHandle.requestPermission) {
      perm = await backupDirHandle.requestPermission(opts);
    }
    backupStatus.folderState = perm === 'granted' ? 'granted' : 'prompt';
    return perm === 'granted';
  } catch (_) {
    backupStatus.folderState = 'error';
    return false;
  }
}

async function writeToLinkedFolder(name, text, requestPerm) {
  if (!backupDirHandle) return false;
  const ok = await checkFolderPermission(!!requestPerm);
  if (!ok) return false;
  try {
    const fh = await backupDirHandle.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
    return true;
  } catch (err) {
    backupStatus.folderState = 'error';
    backupStatus.lastError = 'Folder write failed: ' + err.message;
    return false;
  }
}

async function refreshBackupList() {
  if (!db || !db.objectStoreNames.contains('backups')) { backupList = []; return; }
  try {
    const all = await idb(db.transaction('backups').objectStore('backups').getAll());
    backupList = all
      .map(x => ({
        id: x.id,
        createdAt: x.createdAt || 0,
        day: x.day || '',
        reason: x.reason || 'auto',
        eventCount: x.eventCount || 0,
        latestTs: x.latestTs || 0,
        bytes: x.bytes || (x.json ? x.json.length : 0),
        checksum: x.checksum || '',
        where: x.where || 'IndexedDB'
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch (_) { backupList = []; }
}

async function pruneIdbBackups() {
  if (!db || !db.objectStoreNames.contains('backups')) return;
  const all = await idb(db.transaction('backups').objectStore('backups').getAll());
  const dailies = all.filter(x => x.reason === 'daily').sort((a, b) => b.createdAt - a.createdAt);
  const rolling = all.filter(x => x.reason !== 'daily').sort((a, b) => b.createdAt - a.createdAt);
  const toDelete = [];
  dailies.slice(MAX_DAILY_BACKUPS).forEach(x => toDelete.push(x.id));
  rolling.slice(MAX_ROLLING_BACKUPS).forEach(x => toDelete.push(x.id));
  if (!toDelete.length) return;
  const t = db.transaction('backups', 'readwrite');
  const store = t.objectStore('backups');
  toDelete.forEach(id => store.delete(id));
  await txDone(t);
}

async function runAutoBackup(reason, opts) {
  if (!db || backupStatus.running) return false;
  if (!opts || !opts.force) {
    if (!backupStatus.enabled) return false;
    if (!events.length) return false;
  }
  backupStatus.running = true;
  backupStatus.lastError = '';
  try {
    const payload = buildBackupPayload();
    const json = JSON.stringify(payload);
    const bytes = new Blob([json]).size;
    const now = payload.exportedAt;
    const day = dateOf(now);
    const checksum = fnv1aHex(json);
    const whereParts = [];
    const snapId = (reason === 'daily' ? 'daily-' + day : reason + '-' + now);

    // 1. IndexedDB backups store
    if (db.objectStoreNames.contains('backups')) {
      const t = db.transaction('backups', 'readwrite');
      t.objectStore('backups').put({
        id: snapId,
        createdAt: now,
        day,
        reason,
        eventCount: payload.eventCount,
        latestTs: latestEventTs(payload.events),
        bytes,
        checksum,
        json
      });
      await txDone(t);
      // Keep one daily checkpoint per day automatically alongside rolling snapshots.
      if (reason !== 'daily' && payload.eventCount > 0) {
        const dt = db.transaction('backups', 'readwrite');
        dt.objectStore('backups').put({
          id: 'daily-' + day,
          createdAt: now,
          day,
          reason: 'daily',
          eventCount: payload.eventCount,
          latestTs: latestEventTs(payload.events),
          bytes,
          checksum,
          json
        });
        await txDone(dt);
      }
      await pruneIdbBackups();
      whereParts.push('IndexedDB');
    }

    // 2. OPFS (Origin Private File System)
    if (backupStatus.opfsSupported) {
      try {
        await writeOpfsFile('latest.json', json);
        await writeOpfsFile(day + '.json', json);
        const dir = await getOpfsBackupDir();
        await pruneOpfsDaily(dir);
        whereParts.push('OPFS');
      } catch (err) {
        backupStatus.lastError = 'OPFS: ' + err.message;
      }
    }

    // 3. Optional linked local folder (Chrome / File System Access API)
    if (backupDirHandle) {
      const wroteLatest = await writeToLinkedFolder('time-tracker-autobackup-latest.json', json, !!(opts && opts.requestFolderPerm));
      if (wroteLatest) {
        await writeToLinkedFolder('time-tracker-autobackup-' + day + '.json', json, false);
        whereParts.push('Folder:' + backupDirHandle.name);
      }
    }

    const where = whereParts.join(', ');
    if (db.objectStoreNames.contains('backups')) {
      const existing = await idb(db.transaction('backups').objectStore('backups').get(snapId));
      if (existing) {
        existing.where = where;
        const wt = db.transaction('backups', 'readwrite');
        wt.objectStore('backups').put(existing);
        await txDone(wt);
      }
    }

    backupStatus.lastBackupAt = now;
    backupStatus.lastEventCount = payload.eventCount;
    backupStatus.lastWhere = where || 'none';
    await metaSet('lastBackup', {
      at: now,
      eventCount: payload.eventCount,
      latestTs: latestEventTs(payload.events),
      bytes,
      checksum,
      where: backupStatus.lastWhere
    });
    await checkStorageStatus();
    await refreshBackupList();
    if (tab === 'Settings' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
    return true;
  } catch (err) {
    backupStatus.lastError = err.message || 'Backup failed';
    if (tab === 'Settings' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
    return false;
  } finally {
    backupStatus.running = false;
  }
}

function scheduleAutoBackup(reason) {
  if (!backupStatus.enabled || !events.length) return;
  const now = Date.now();
  if (!backupFirstDirtyAt) backupFirstDirtyAt = now;
  clearTimeout(backupDebounceTimer);
  const waited = now - backupFirstDirtyAt;
  const delay = waited >= AUTOBACKUP_MAX_WAIT_MS ? 200 : AUTOBACKUP_DEBOUNCE_MS;
  backupDebounceTimer = setTimeout(() => {
    backupFirstDirtyAt = 0;
    backupDebounceTimer = null;
    runAutoBackup(reason || 'auto');
  }, delay);
}

function flushAutoBackup(reason) {
  if (backupDebounceTimer) {
    clearTimeout(backupDebounceTimer);
    backupDebounceTimer = null;
    backupFirstDirtyAt = 0;
    runAutoBackup(reason || 'background');
  }
}

async function initAutoBackup() {
  backupStatus.opfsSupported = !!(navigator.storage && navigator.storage.getDirectory);
  backupStatus.folderSupported = typeof window.showDirectoryPicker === 'function';
  const savedEnabled = await metaGet('autobackupEnabled');
  backupStatus.enabled = savedEnabled === null ? true : !!savedEnabled;
  const savedLast = await metaGet('lastBackup');
  if (savedLast) {
    backupStatus.lastBackupAt = savedLast.at || 0;
    backupStatus.lastEventCount = savedLast.eventCount || 0;
    backupStatus.lastWhere = savedLast.where || '';
  }
  const savedHandle = await metaGet('backupDirHandle');
  if (savedHandle) {
    backupDirHandle = savedHandle;
    await checkFolderPermission(false);
  }
  await refreshBackupList();

  // Recovery guard: if events store is empty while persistent backup has data, surface a 1-tap restore banner.
  recoveryCandidate = null;
  if (!events.length) {
    const idbLatest = backupList.find(b => b.eventCount > 0);
    if (idbLatest) {
      recoveryCandidate = { source: 'idb', id: idbLatest.id, eventCount: idbLatest.eventCount, createdAt: idbLatest.createdAt };
    } else if (backupStatus.opfsSupported) {
      const txt = await readOpfsFile('latest.json');
      if (txt) {
        try {
          const parsed = JSON.parse(txt);
          const arr = Array.isArray(parsed) ? parsed : (parsed && parsed.events);
          if (Array.isArray(arr) && arr.length > 0) {
            recoveryCandidate = { source: 'opfs', eventCount: arr.length, createdAt: (parsed && parsed.exportedAt) || 0 };
          }
        } catch (_) {}
      }
    }
  } else if (backupStatus.enabled) {
    const stale = !savedLast || (Date.now() - savedLast.at > 86400000);
    const changed = !savedLast || savedLast.eventCount !== events.length || savedLast.latestTs !== latestEventTs(events);
    if (stale || changed) runAutoBackup(stale ? 'daily' : 'startup');
  }
}

async function loadSnapshotObject(idOrOpfs) {
  if (idOrOpfs === '__opfs__') {
    const txt = await readOpfsFile('latest.json');
    if (!txt) return null;
    return JSON.parse(txt);
  }
  if (!db || !db.objectStoreNames.contains('backups')) return null;
  const row = await idb(db.transaction('backups').objectStore('backups').get(idOrOpfs));
  return row && row.json ? JSON.parse(row.json) : null;
}

function downloadJsonFile(text, filename) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------- event recording ----------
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
  scheduleAutoBackup('auto');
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
  } catch (_) { return []; }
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
  try { if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 500]); } catch (_) {}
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
  if (alarmDef.id && !(opts && opts.allowDuplicate)) {
    const existing = activeAlarms.find(a => a.alarmId === alarmDef.id && !a.ringing);
    if (existing) {
      existing.endsAt = now + durationSec * 1000;
      existing.durationSec = durationSec;
      saveActiveAlarms();
      paintRingBanner();
      if (tab === 'Home' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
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
  const ringingList = [];
  activeAlarms.forEach(a => {
    if (now >= a.endsAt) {
      if (!a.ringing) { a.ringing = true; newlyRung = true; notifyAlarm(a); }
      ringingList.push(a);
    }
  });
  if (newlyRung) {
    saveActiveAlarms();
    paintRingBanner();
    if (tab === 'Home' && !(document.activeElement && document.activeElement.closest('#view form'))) render();
  }
  if (ringingList.length) {
    document.title = (Math.floor(now / 1000) % 2 === 0 ? BELL + ' ' : ALARM_ICON + ' ') + ringingList[0].name + ' \u2014 ' + BASE_TITLE;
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
        <div><b>${BELL} ${esc(a.name)}</b> <span class="num" data-ring-overdue="${esc(a.instanceId)}">&middot; overdue ${fmtCountdown(Date.now() - a.endsAt)}</span></div>
        <div class="btn-row tight">
          <button class="small" data-do="snoozeAlarm" data-id="${esc(a.instanceId)}">Snooze ${fmtDurShort(a.snoozeSec)}</button>
          <button class="small" data-do="dismissAlarm" data-id="${esc(a.instanceId)}">Dismiss</button>
        </div>
      </div>`).join('');
  }
}
function updateAlarmsLive() {
  const now = Date.now();
  const remEls = new Map();
  const barEls = new Map();
  const ovEls = new Map();
  document.querySelectorAll('[data-alarm-rem]').forEach(el => remEls.set(el.dataset.alarmRem, el));
  document.querySelectorAll('[data-alarm-bar]').forEach(el => barEls.set(el.dataset.alarmBar, el));
  document.querySelectorAll('[data-ring-overdue]').forEach(el => ovEls.set(el.dataset.ringOverdue, el));
  activeAlarms.forEach(a => {
    const remEl = remEls.get(a.instanceId);
    const barEl = barEls.get(a.instanceId);
    const ovEl = ovEls.get(a.instanceId);
    const remMs = a.endsAt - now;
    if (remEl) remEl.textContent = a.ringing ? 'RINGING +' + fmtCountdown(now - a.endsAt) : fmtCountdown(Math.max(0, remMs));
    if (ovEl && a.ringing) ovEl.textContent = '\u00B7 overdue ' + fmtCountdown(now - a.endsAt);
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
    let more = true, loops = 0, receivedAny = false;
    while (more && loops < 50) {
      loops++;
      const batch = events.filter(e => e.pending).slice(0, 500);
      const prevCursor = +conf('cursor') || 0;
      const res = await fetch(conf('url'), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          key: conf('key'),
          since: prevCursor,
          events: batch.map(({ pending, ...e }) => e)
        })
      });
      const out = await res.json();
      if (!out.ok) throw new Error(out.error || 'server refused');
      const byId = new Map(events.map(e => [e.id, e]));
      batch.forEach(e => { delete e.pending; });
      out.events.forEach(e => byId.set(e.id, e));
      if (out.events.length) receivedAny = true;
      events = [...byId.values()];
      await save(batch.concat(out.events));
      conf('cursor', out.cursor);
      const progressed = batch.length > 0 || out.events.length > 0 || +out.cursor !== prevCursor;
      more = (out.more && progressed) || events.some(e => e.pending);
      if (!progressed) break;
    }
    conf('lastSync', Date.now());
    if (receivedAny) scheduleAutoBackup('auto');
    refresh();
  } catch (err) { syncError = err.message; }
  syncing = false; paintSync();
}
function paintSync() {
  const n = events.filter(e => e.pending).length, b = $('#sync');
  const t = +conf('lastSync');
  let text, cls = '';
  if (!conf('url')) { text = `\u25CF Saved on this device (${n} events). Set up sync in Settings.`; cls = 'warn'; }
  else if (!navigator.onLine) { text = `\u25CF Offline \u00B7 ${n} waiting`; cls = 'warn'; }
  else if (syncing) text = `\u25CF Syncing\u2026 ${n}`;
  else if (syncError) { text = `\u25CF Sync failed: ${syncError} \u00B7 tap to retry`; cls = 'bad'; }
  else if (n) { text = `\u25CF ${n} waiting \u00B7 tap to sync`; cls = 'warn'; }
  else text = t ? `\u25CF Synced \u00B7 ${clock(t)}` : '\u25CF Not synced yet \u00B7 tap to sync';
  b.textContent = text; b.className = cls;
}

// ---------- helpers ----------
const clock = ts => new Date(ts + TZ_MS).toISOString().slice(11, 19);
const dateOf = ts => new Date(ts + TZ_MS).toISOString().slice(0, 10);
const stampOf = ts => ts ? dateOf(ts) + ' ' + clock(ts) : 'never';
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
  if (b == null || !isFinite(b)) return '\u2014';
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
  if (h == null || !isFinite(h)) return '\u2014';
  const totalSec = Math.round(Math.abs(h) * 3600);
  if (totalSec === 0) return '0h 00m 00s';
  const neg = h < 0;
  const hh = Math.floor(totalSec / 3600);
  const mm = Math.floor((totalSec % 3600) / 60);
  const ss = totalSec % 60;
  return (neg ? '-' : '') + hh + 'h ' + String(mm).padStart(2, '0') + 'm ' + String(ss).padStart(2, '0') + 's';
};
const signedHours = h => {
  if (h == null || !isFinite(h)) return '\u2014';
  const totalSec = Math.round(Math.abs(h) * 3600);
  if (totalSec === 0) return '0h 00m 00s';
  return (h > 0 ? '+' : '') + hours(h);
};
const elapsed = ms => [ms / 3600000, ms / 60000 % 60, ms / 1000 % 60].map(x => String(Math.floor(Math.max(0, x))).padStart(2, '0')).join(':');
const name = path => path.split('.').map((p, i, a) => (state.cats[a.slice(0, i + 1).join('.')] || {}).label || p).join(' \u203A ');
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
const ruleVisibleOnHome = r => !!(r.showButton || r.autoOnStop);
const ruleMatchesCat = (r, cat) => ruleVisibleOnHome(r) && (r.cat === cat || (r.cat !== '*' && matches(cat, r.cat)));
const alarmsForEvent = (triggerOn, cat) => liveAlarms().filter(a => a.triggerOn === triggerOn && (a.cat === '*' || (a.cat && matches(cat, a.cat))));
const alarmSummary = a => {
  const parts = [fmtDurShort(a.durationSec)];
  if (a.triggerOn === 'start') parts.push('on start ' + (a.cat === '*' ? 'any' : name(a.cat)));
  else if (a.triggerOn === 'stop') parts.push('on stop ' + (a.cat === '*' ? 'any' : name(a.cat)));
  else parts.push('manual / rule');
  if (a.sound) parts.push('sound');
  if (a.vibrate) parts.push('vibrate');
  return parts.join(' \u00B7 ');
};
const ruleSummary = r => {
  const parts = [];
  if (r.stopCats.length) parts.push(STOP_ICON + ' ' + r.stopCats.map(name).join(', '));
  if (r.startCats.length) parts.push(PLAY_ICON + ' ' + r.startCats.map(name).join(', '));
  if (r.alarmId && state.alarms[r.alarmId] && !state.alarms[r.alarmId].archived) {
    parts.push(ALARM_ICON + ' ' + (state.alarms[r.alarmId].name || fmtDurShort(state.alarms[r.alarmId].durationSec)));
  }
  return parts.join(' \u00B7 ') || 'no extra actions';
};
const weightsSummary = w => {
  const monSatSame = w.slice(0, 6).every(x => Math.abs(x - w[0]) < 1e-6);
  if (monSatSame) return `Mon\u2013Sat ${fmtW(w[0])} \u00B7 Sun ${fmtW(w[6])}`;
  return DAYS.map((d, i) => `${d} ${fmtW(w[i])}`).join(' \u00B7 ');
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
  : `${cfg.days.length === 7 ? 'every day' : (cfg.days.length ? cfg.days.map(i => DAYS[i]).join(', ') : 'no days')} ${cfg.allDay ? 'all day' : `${fmtMin(cfg.startMin)}\u2013${fmtMin(cfg.endMin)}`}`;
const eqDaysText = s => s.isThisWeek
  ? (s.weightLeft > 0 ? `${s.daysLeft}d (${fmtW(s.weightLeft)} eq-days)` : '0 eq-days left')
  : s.isFuture ? `${s.daysLeft}d (${fmtW(s.weightLeft)} eq-days)` : 'week ended';
const planWeekNow = () => weekOf(Date.now()) + planWeekShift * 7;

let toastTimer;
function toast(text, label, act) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(text)}</span>` + (label ? `<button type="button">${esc(label)}</button>` : '');
  if (label) t.querySelector('button').onclick = () => { t.hidden = true; act(); };
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 5500);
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
  if (s === 'ignored_already_running') toast(`\u26A0 ${name(cat)} is already running. Tap recorded anyway.`);
  else if (s === 'ignored_not_running') toast(`\u26A0 Nothing to stop. Tap recorded anyway.`, 'Start it', () => tap('start', cat));
  else {
    const fired = alarmsForEvent(action, cat);
    fired.forEach(a => launchAlarm(a));
    const extra = fired.length ? ` \u00B7 ${ALARM_ICON} ${fired.map(a => a.name || fmtDurShort(a.durationSec)).join(', ')}` : '';
    toast(`${action === 'start' ? PLAY_ICON : STOP_ICON} ${name(cat)} ${action === 'start' ? 'started' : 'stopped'}${extra}`, 'Undo', undo);
  }
}

// Execute a Stop + Trigger action: stops target timer(s) + rule stopCats, starts rule startCats,
// and fires linked rule alarm plus any direct stop/start alarms (deduped, loop-free).
async function stopWithRules(targetCat, explicitRules) {
  const matched = explicitRules || [];
  if (!matched.length) return tap('stop', targetCat);

  const created = [];
  const stoppedCats = [];
  const startedCats = [];
  const msgs = [];
  const notes = [];
  const live = new Set(liveCats());

  if (targetCat === '*') {
    const runningNow = Object.keys(state.running);
    const stopSet = [...new Set(runningNow.concat(...matched.map(r => r.stopCats)))];
    for (const c of stopSet) {
      state = derive(events);
      if (!state.running[c]) continue;
      const e = await record('stop', c, { triggerRule: matched[0].id }, { batch: true });
      created.push(e.id);
      stoppedCats.push(c);
      msgs.push(`${STOP_ICON} ${name(c)}`);
    }
    if (!stoppedCats.length) notes.push('nothing running');
  } else {
    const primary = await record('stop', targetCat, { triggerRule: matched[0].id }, { batch: true });
    created.push(primary.id);
    state = derive(events);
    if (state.status[primary.id] === 'ignored_not_running') {
      refresh(); sync();
      toast(`\u26A0 Nothing to stop. Tap recorded anyway.`, 'Start it', () => tap('start', targetCat));
      return;
    }
    stoppedCats.push(targetCat);
    msgs.push(`${STOP_ICON} ${name(targetCat)}`);
    const extraStops = [...new Set([].concat(...matched.map(r => r.stopCats)))].filter(c => c !== targetCat);
    for (const c of extraStops) {
      state = derive(events);
      if (!state.running[c]) { notes.push(`${name(c)} not running`); continue; }
      const e = await record('stop', c, { triggeredBy: primary.id }, { batch: true });
      created.push(e.id);
      stoppedCats.push(c);
      msgs.push(`${STOP_ICON} ${name(c)}`);
    }
  }

  const startSet = [...new Set([].concat(...matched.map(r => r.startCats)))];
  for (const c of startSet) {
    state = derive(events);
    if (!live.has(c)) { notes.push(`${name(c)} archived`); continue; }
    if (state.running[c]) { notes.push(`${name(c)} already running`); continue; }
    const e = await record('start', c, { triggeredBy: created[0] || matched[0].id }, { batch: true });
    created.push(e.id);
    startedCats.push(c);
    msgs.push(`${PLAY_ICON} ${name(c)}`);
  }

  // Trigger linked rule alarms + direct stop/start alarms for all affected timers (deduped).
  const firedIds = new Set();
  const fireAlarm = a => {
    if (!a || a.archived || firedIds.has(a.id)) return;
    firedIds.add(a.id);
    launchAlarm(a);
    msgs.push(`${ALARM_ICON} ${a.name || fmtDurShort(a.durationSec)}`);
  };
  matched.forEach(r => { if (r.alarmId) fireAlarm(state.alarms[r.alarmId]); });
  stoppedCats.forEach(c => alarmsForEvent('stop', c).forEach(fireAlarm));
  startedCats.forEach(c => alarmsForEvent('start', c).forEach(fireAlarm));

  refresh(); sync();
  const label = msgs.join(' \u00B7 ') + (notes.length ? ` (${notes.join(', ')})` : '');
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
    return r.left > SEC_EPS ? { text: 'short', cls: 'bad' } : { text: 'met', cls: 'ok' };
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
    <div class="stat"><span class="mute">Plan: </span><span class="num">${hours(r.basePerUnit)}/eq</span>${s.todayWeight != null ? ` <span class="mute">(today ${fmtW(s.todayWeight)}&times; = ${hours(r.baseToday)})</span>` : ''}</div>
    ${pv ? `<div class="stat ${pv.cls}" data-live="${k}:prior">${pv.text}</div>` : ''}
    <div class="stat"><span class="mute">Need from today: </span><b class="num" data-live="${k}:sp">${hours(r.startPacePerUnit)}/eq</b>${p ? `<span class="${p.cls}" data-live="${k}:spd"> &middot; ${p.text}</span>` : ''}</div>
    <div class="stat"><span class="mute">Today: </span><span class="num" data-live="${k}:tdone">${hours(r.doneToday)}</span> / <span class="num" data-live="${k}:ttgt">${hours(r.todayTarget)}</span><span class="num" data-live="${k}:tleft">${s.todayWeight === 0 ? ' (rest day)' : r.todayLeft > SEC_EPS ? ` &middot; <b>${hours(r.todayLeft)}</b> left today` : ' &middot; <b class="okText">done today</b>'}</span></div>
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
      <td>${DAYS[d.wd]}${d.isToday ? ' &bull;' : ''}</td>
      <td class="num">${fmtW(d.weight)}</td>
      <td class="num">${hours(d.planned)}</td>
      <td class="num" data-live="${esc(key)}:d${d.wd}a">${hours(d.actual)}</td>
      <td class="num ${dCls}" data-live="${esc(key)}:d${d.wd}f">${signedHours(d.diff)}</td>
    </tr>`;
  }).join('');
  return `<details class="plain-fold" data-detail="${esc(id)}"${isOpen}><summary>Daily breakdown (Mon&ndash;Sun)</summary>
    <table class="day-table"><thead><tr><th>Day</th><th>Wt</th><th>Plan</th><th>Actual</th><th>Diff</th></tr></thead>
    <tbody>${rowsHtml}</tbody></table></details>`;
}

function renderRecoveryBanner() {
  if (!recoveryCandidate || events.length) return '';
  return `<div class="card warn-card">
    <b>Local backup found (${recoveryCandidate.eventCount} events)</b>
    <div class="mute">Saved ${esc(stampOf(recoveryCandidate.createdAt))} in ${recoveryCandidate.source === 'opfs' ? 'OPFS persistent storage' : 'IndexedDB backups'}. Local event log is currently empty.</div>
    <div class="btn-row">
      <button class="primary small" type="button" data-do="recoverFromCandidate">Restore backup</button>
      <button class="small" type="button" data-do="dismissRecovery">Dismiss</button>
    </div>
  </div>`;
}

// ---------- screens ----------
const screens = {
  Home() {
    const rules = liveStopRules();
    const alarmDefs = liveAlarms();
    const runningList = Object.values(state.running);
    const running = runningList.map(r => {
      const presetBtns = rules.filter(x => ruleMatchesCat(x, r.cat));
      const extraBtns = presetBtns.map(q => {
        const sub = ruleSummary(q);
        const label = q.name || 'Stop & trigger';
        return `<button class="trigger small" type="button" data-do="runRule" data-id="${esc(q.id)}" data-cat="${esc(r.cat)}">
          <span>${esc(label)}</span>
          <span class="trg-sub">${STOP_ICON} ${esc(name(r.cat))} &middot; ${esc(sub)}</span>
        </button>`;
      }).join('');
      return `<div class="card">
        <div class="row-nowrap">
          <div class="row-main"><b>${esc(name(r.cat))}</b><div class="mute">since ${clock(r.start)} &middot; ${esc(r.device)}</div></div>
          <span class="clock" data-since="${r.start}">${elapsed(Date.now() - r.start)}</span>
        </div>
        <div class="btn-row">
          <button class="primary" type="button" data-do="stopOnly" data-cat="${esc(r.cat)}">${STOP_ICON} Stop</button>
          <button class="small" type="button" data-do="quickSwitch" data-cat="${esc(r.cat)}">Stop &amp; switch&hellip;</button>
          ${extraBtns}
        </div>
      </div>`;
    }).join('');
    const stopAllBtns = runningList.length ? rules.filter(x => x.cat === '*' && ruleVisibleOnHome(x)).map(q =>
      `<button class="trigger small" type="button" data-do="runRule" data-id="${esc(q.id)}" data-cat="*">
        <span>${esc(q.name || 'Stop all & trigger')}</span>
        <span class="trg-sub">${STOP_ICON} All running &middot; ${esc(ruleSummary(q))}</span>
      </button>`
    ).join('') : '';

    const activeAlarmsHtml = activeAlarms.map(a => {
      const remMs = a.endsAt - Date.now();
      const total = Math.max(1000, a.durationSec * 1000);
      const pct = a.ringing ? 100 : Math.min(100, Math.max(0, (total - remMs) / total * 100));
      return `<div class="card alarm-card${a.ringing ? ' ringing' : ''}">
        <div class="row-nowrap">
          <div class="row-main"><b>${a.ringing ? BELL + ' ' : ALARM_ICON + ' '}${esc(a.name)}</b><div class="mute">${a.snoozeCount ? `snoozed ${a.snoozeCount}&times;` : `target ${fmtDurShort(a.durationSec)}`}</div></div>
          <span class="clock" data-alarm-rem="${esc(a.instanceId)}">${a.ringing ? 'RINGING +' + fmtCountdown(Date.now() - a.endsAt) : fmtCountdown(Math.max(0, remMs))}</span>
        </div>
        <div class="bar alarm-bar"><i data-alarm-bar="${esc(a.instanceId)}" style="width:${pct}%"></i></div>
        <div class="btn-row">
          <button class="small" type="button" data-do="snoozeAlarm" data-id="${esc(a.instanceId)}">Snooze ${fmtDurShort(a.snoozeSec)}</button>
          <button class="small" type="button" data-do="extendAlarm" data-id="${esc(a.instanceId)}" data-sec="60">+1m</button>
          <button class="small${a.ringing ? ' danger' : ''}" type="button" data-do="dismissAlarm" data-id="${esc(a.instanceId)}">${a.ringing ? 'Dismiss' : 'Cancel'}</button>
        </div>
      </div>`;
    }).join('');
    const alarmStartBtns = alarmDefs.map(a =>
      `<button class="small" type="button" data-do="startAlarm" data-id="${esc(a.id)}">${ALARM_ICON} ${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</button>`
    ).join('');
    const quickAlarmOpen = openDetails.has('home-quick-alarm') ? ' open' : '';

    const all = liveCats(), tops = [...new Set(all.map(c => c.split('.')[0]))];
    const buttons = tops.map(c => `<button type="button" data-do="pick" data-cat="${esc(c)}">${esc(name(c))}${all.some(x => x.startsWith(c + '.')) ? ' \u25B8' : ''}</button>`).join('');
    const recent = [...new Set(state.sessions.filter(s => !s.imported && s.cat.includes('.') && all.includes(s.cat))
      .sort((a, b) => b.start - a.start).map(s => s.cat))].slice(0, 4);
    const today = dateOf(Date.now());
    const log = sortEvents(events).reverse().filter(e => (e.action === 'start' || e.action === 'stop') && dateOf(e.ts) === today)
      .map(e => `<div class="tap-row">
        <span class="row-main num">${clock(e.ts)} &middot; ${e.action} ${esc(name(e.cat))}${e.data && (e.data.triggeredBy || e.data.triggerRule) ? ' <span class="mute">(auto)</span>' : ''}</span>
        <span class="tap-status ${state.status[e.id] === 'ok' ? 'mute' : 'warnText'}">${e.pending ? '\u23F3' : '\u2713'}${state.status[e.id] === 'ok' ? '' : ' ' + esc(state.status[e.id].replace(/_/g, ' '))}</span>
      </div>`).join('');

    return `${renderRecoveryBanner()}
      <h2>Running</h2>${running || '<p class="mute">Nothing running.</p>'}
      ${stopAllBtns ? `<div class="btn-row" style="margin-bottom:8px">${stopAllBtns}</div>` : ''}
      <h2>Alarms</h2>
      ${activeAlarmsHtml}
      ${alarmStartBtns ? `<div class="btn-row" style="margin-top:0;margin-bottom:8px">${alarmStartBtns}</div>` : ''}
      <details class="card plain-fold" data-detail="home-quick-alarm"${quickAlarmOpen}>
        <summary>Quick countdown alarm</summary>
        <form data-form="quickAlarm" style="margin-top:8px">
          <div class="form-row">
            <input name="name" placeholder="Label (optional)" maxlength="32">
            <input name="minutes" type="number" step="any" min="0.1" max="1440" value="25" style="flex:0 0 76px" required>
            <span class="mute unit">min</span>
            <button class="primary small" type="submit">Start</button>
          </div>
        </form>
      </details>
      ${recent.length ? `<h2>Recent</h2><div class="btn-row" style="margin-top:0">${recent.map(c => `<button type="button" class="small" data-do="start" data-cat="${esc(c)}">${esc(name(c))}</button>`).join('')}</div>` : ''}
      <h2>Start</h2>${buttons ? `<div class="grid">${buttons}</div>` : `<div class="card">No categories yet. If you have synced before on another device, set up sync in Settings first.
        <p><button class="primary" type="button" data-do="defaults">Add my usual categories</button></p></div>`}
      <h2>Today&rsquo;s taps</h2><div class="card">${log || '<span class="mute">None.</span>'}</div>`;
  },

  History() {
    const all = liveCats();
    const filtered = state.sessions
      .filter(s => !historyCat || matches(s.cat, historyCat))
      .sort((a, b) => b.start - a.start);
    const shown = filtered.slice(0, historyLimit);
    const days = {};
    shown.forEach(s => (days[dateOf(s.start)] = days[dateOf(s.start)] || []).push(s));
    const filterBar = `<div style="margin-top:14px">
      <select id="hist-filter" style="width:100%">
        <option value="">All categories (${state.sessions.length})</option>
        ${all.map(c => `<option value="${esc(c)}"${historyCat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}
      </select>
    </div>`;
    const listHtml = Object.entries(days).map(([d, list]) => `<h2>${d}</h2>` + list.map(s => `<div class="card hist-row">
      <div class="row-main"><b>${esc(name(s.cat))}</b>${s.mult < 0 ? ' <span class="mute">(subtracts)</span>' : ''}<div class="mute num">${clock(s.start)}&ndash;${s.end == null ? 'running' : clock(s.end)} &middot; ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}</div></div>
      <div class="row-side"><button type="button" class="small" data-do="edit" data-id="${esc(s.id)}">Edit</button></div>
    </div>`).join('')).join('');
    const moreBtn = filtered.length > shown.length
      ? `<p><button type="button" data-do="moreHistory" style="width:100%">Show more (${filtered.length - shown.length} older)</button></p>`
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
      return `<div class="mute" style="margin-top:10px">12-week trend</div><div class="spark" title="12 weeks">${v.map((h, i) => `<i class="${h <= 0 ? 'zero' : ''}" style="height:${h / max * 100}%" title="${weekLabel(week - (11 - i) * 7)}: ${hours(h)}"></i>`).join('')}</div>`;
    };
    const renderCard = (r, isTotal) => {
      const rawKey = isTotal ? '__total__' : r.key;
      const m = renderSummaryMetrics(r, s);
      const pill = statusPill(Object.assign({ kind: 'total' }, r), s);
      const k = esc(rawKey);
      const id = `sum:${rawKey}`;
      const isOpen = openDetails.has(id) ? ' open' : '';
      const pdText = r.perDay != null ? `${hours(r.perDay)}/eq` : '\u2014';
      const title = isTotal ? 'All categories' : esc(keyName(r.key));
      const carryNote = r.carry ? ` <span class="mute">(${isTotal ? 'incl. ' : '+'}${hours(r.carry)} carried)</span>` : '';
      return `<details class="card sum-card" data-detail="${esc(id)}"${isOpen}>
        <summary>
          <div class="row-nowrap">
            <b class="chev row-main">${title}</b>
            <span class="pill ${pill.cls}" data-live="${k}:pill">${esc(pill.text)}</span>
          </div>
          <div class="bar"><i data-live="${k}:bar" style="width:${m.pct}%"></i></div>
          <div class="num" style="font-size:14px">
            <span data-live="${k}:done">${hours(r.done)}</span> / ${hours(m.totalGoal)}${carryNote}
            &middot; <b data-live="${k}:left">${hours(r.left)}</b> left
          </div>
          <div class="mute num" style="margin-top:2px">
            <b data-live="${k}:pd">${pdText}</b> &middot; <span data-live="${k}:eqdays">${esc(eqDaysLabel)}</span>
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
    const hasOnlyNonTop = s.rows.length > 0 && !s.rows.some(r => r.kind === 'category');
    const untargetedNote = untargetedTops.length
      ? `<p class="mute">Not counted in All categories (no weekly target): ${esc(untargetedTops.map(name).join(', '))}.</p>`
      : '';
    const subOnlyNote = hasOnlyNonTop
      ? `<p class="mute">Only top-level category targets add into All categories (subcategories and combinations stay separate so hours aren&rsquo;t double-counted).</p>`
      : '';
    const from = dayStart(dayIndex(now)), bars = s.intervals.filter(v => v.mult > 0 && v.end > from && v.start < from + DAY_MS)
      .map(v => `<i style="left:${Math.max(0, v.start - from) / DAY_MS * 100}%;width:${(Math.min(v.end, from + DAY_MS) - Math.max(v.start, from)) / DAY_MS * 100}%" title="${esc(name(v.cat))} (${clock(v.start)}\u2013${clock(v.end)})"></i>`).join('');
    return `<div class="week-nav">
        <button type="button" class="icon-btn" data-do="week" data-n="-1">\u25C0</button>
        <div class="week-title"><b>Week of ${weekLabel(week)}</b><span>${s.isThisWeek ? 'Current week' : s.isPast ? 'Past week' : 'Upcoming week'}</span></div>
        ${weekShift !== 0 ? `<button type="button" class="small" data-do="weekToday">Today</button>` : ''}
        <button type="button" class="icon-btn" data-do="week" data-n="1">\u25B6</button>
      </div>
      <p class="mute num"><span data-live="__asof">As of ${clock(now)}</span> &middot; Weights: ${esc(weightsSummary(s.weights))} (${fmtW(s.weekWeight)} eq)</p>
      ${renderCard(t, true)}
      ${s.rows.length ? `<div class="row-nowrap" style="margin:14px 0 8px"><h2 style="margin:0">Categories</h2><button type="button" class="small" data-do="${anyCollapsed ? 'expandAllSum' : 'collapseAllSum'}">${anyCollapsed ? 'Expand all' : 'Collapse all'}</button></div>` : ''}
      ${s.rows.map(r => renderCard(r, false)).join('') || '<p class="mute">No targets for this week. Add them under Plan.</p>'}
      ${subOnlyNote}${untargetedNote}
      <h2>Today, 00&ndash;24</h2><div class="timeline">${bars}</div>`;
  },

  Plan() {
    const all = liveCats(), tops = all.filter(c => !c.includes('.'));
    const thisWeek = weekOf(Date.now());
    const week = planWeekNow();
    const weekLbl = weekLabel(week);
    const combos = Object.values(state.combos).filter(c => !c.archived);
    const rules = liveStopRules();
    const alarmDefs = liveAlarms();
    const keys = all.concat(combos.map(c => 'combo:' + c.id));
    const curW = weightsFor(state.weights, week);
    const wSum = curW.reduce((a, b) => a + b, 0);
    const curPause = pauseCfgFor(state, week);
    const pauseTargets = [...new Set(all.concat(curPause.targetCat ? [curPause.targetCat] : []))];

    const activeTargetsHtml = keys.filter(k => targetFor(state.targets[k], week) != null).map(k => {
      const h = targetFor(state.targets[k], week);
      const eff = targetEffectiveWeek(state.targets[k], week);
      const effTag = eff === week ? 'set this week' : `from ${weekLabel(eff)}`;
      return `<div class="target-row">
        <div class="row-main"><b>${esc(keyName(k))}</b> <span class="mute">(${esc(effTag)})</span></div>
        <span class="num">${h}h / wk</span>
      </div>`;
    }).join('');

    const histRows = keys.filter(k => state.targets[k] && Object.keys(state.targets[k]).length).map(k => {
      const changes = targetHistory(state.targets[k]);
      const trail = changes.map(c => `${c.label}: ${c.hours === 0 ? 'off' : c.hours + 'h'}`).join(' &rarr; ');
      return `<tr><td><b>${esc(keyName(k))}</b></td><td class="num" style="text-align:left;white-space:normal">${trail}</td></tr>`;
    }).join('');
    const histOpen = openDetails.has('plan-target-history') ? ' open' : '';

    return `<div class="week-nav">
        <button type="button" class="icon-btn" data-do="planWeek" data-n="-1">\u25C0</button>
        <div class="week-title"><b>Planning: ${weekLbl}</b><span>${week === thisWeek ? 'Current week' : week < thisWeek ? 'Past week' : 'Future week'} &middot; edits won&rsquo;t overwrite prior weeks</span></div>
        ${planWeekShift !== 0 ? `<button type="button" class="small" data-do="planWeekToday">Now</button>` : ''}
        <button type="button" class="icon-btn" data-do="planWeek" data-n="1">\u25B6</button>
      </div>

      <h2>Weekly targets (${weekLbl})</h2>
      <div class="card">${activeTargetsHtml || '<span class="mute">None active for this week.</span>'}</div>
      <form data-form="target" class="card">
        <div class="form-row">
          <select name="key">${options(keys, keyName)}</select>
          <input name="hours" type="number" step="any" min="0" max="168" placeholder="Hours" style="flex:0 0 92px" required>
        </div>
        <label class="field">Scope
          <select name="scope">
            <option value="onward">From week of ${weekLbl} onward (keeps prior weeks untouched)</option>
            <option value="only">This week only (${weekLbl}; reverts next week)</option>
          </select>
        </label>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">Set target</button>
          <span class="mute">0 removes target for that scope.</span>
        </div>
      </form>
      ${histRows ? `<details class="card plain-fold" data-detail="plan-target-history"${histOpen}>
        <summary>Target history by week</summary>
        <table class="hist-table"><thead><tr><th>Item</th><th>Schedule</th></tr></thead><tbody>${histRows}</tbody></table>
      </details>` : ''}

      <h2>Carried into ${weekLbl}</h2>
      <form data-form="carry" class="card">
        <div class="form-row">
          <select name="key">${options(tops, name)}</select>
          <input name="hours" type="number" step="any" placeholder="Hours" style="flex:0 0 92px" required>
          <button type="submit">Override</button>
        </div>
        <span class="mute">Use for sick days, holidays, or a starting balance for week of ${weekLbl}.</span>
      </form>

      <h2>Stop &amp; Trigger buttons</h2>
      <p class="mute" style="margin-top:-2px">The primary <b>Stop</b> button on Home always stops only that timer. Add extra buttons below that <b>both stop AND trigger</b> other timers/alarms.</p>
      ${rules.map(r => `<div class="card row-nowrap">
        <div class="row-main"><b>${esc(r.name || (r.cat === '*' ? 'Stop all' : name(r.cat)))}</b>
          <div class="mute">On <b>${esc(r.cat === '*' ? 'all running' : name(r.cat))}</b> &rarr; ${esc(ruleSummary(r))}${ruleVisibleOnHome(r) ? '' : ' &middot; hidden'}</div>
        </div>
        <div class="row-side">
          <button type="button" class="small" data-do="editRule" data-id="${esc(r.id)}">Edit</button>
          <button type="button" class="small" data-do="dropRule" data-id="${esc(r.id)}">Remove</button>
        </div>
      </div>`).join('')}
      <form data-form="stopRule" class="card">
        <input name="name" placeholder="Button label (e.g. Break 15m, Switch to Biz)" maxlength="40">
        <label class="field">Shown on running timer
          <select name="cat"><option value="*">All running timers (*)</option>${options(all, name)}</select>
        </label>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Also stop:</div><div class="chk-grid">${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div></div>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Auto-start:</div><div class="chk-grid">${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div></div>
        <label class="field">Also start alarm
          <select name="alarmId"><option value="">None</option>${alarmDefs.map(a => `<option value="${esc(a.id)}">${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</option>`).join('')}</select>
        </label>
        <label class="chk-plain"><input type="checkbox" name="showButton" checked> Show as a Stop &amp; Trigger button on Home</label>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">Add Stop &amp; Trigger button</button>
        </div>
        <span class="mute">Auto-triggered actions never chain into other stop rules (prevents loops).</span>
      </form>

      <h2>Groups and subgroups</h2>
      ${all.map(c => {
        const sibs = siblingsOf(c, all);
        const idx = sibs.indexOf(c);
        const depth = c.split('.').length - 1;
        const indent = Math.min(depth, 3) * 14;
        return `<div class="card cat-row" style="margin-left:${indent}px">
          <span class="cat-main"><b>${esc(name(c))}</b>
            <div class="mute">${esc(c)}${(() => {
              const pf = state.cats[c].pausesWork;
              if (matches(c, curPause.targetCat)) return '';
              if (pf === true) return ` &middot; pauses ${esc(curPause.targetCat)}${curPause.enabled ? '' : ' (off)'}`;
              if (pf == null && curPause.defaultPauses) return ` &middot; pauses ${esc(curPause.targetCat)} (${curPause.enabled ? 'default' : 'off'})`;
              return '';
            })()}${state.cats[c].carry ? ' &middot; carries over' : ''}</div>
          </span>
          <span class="cat-actions">
            <button type="button" class="icon-btn" data-do="moveCatOrder" data-cat="${esc(c)}" data-dir="-1" title="Move up"${idx === 0 ? ' disabled' : ''}>&uarr;</button>
            <button type="button" class="icon-btn" data-do="moveCatOrder" data-cat="${esc(c)}" data-dir="1" title="Move down"${idx === sibs.length - 1 ? ' disabled' : ''}>&darr;</button>
            <button type="button" class="small" data-do="cat" data-cat="${esc(c)}">Edit</button>
          </span>
        </div>`;
      }).join('')}
      <form data-form="cat" class="card">
        <div class="form-row">
          <input name="label" placeholder="New group / subgroup" required maxlength="40">
          <select name="parent"><option value="">top-level group</option>${options(all, c => 'under ' + name(c))}</select>
          <button class="primary" type="submit">Add</button>
        </div>
      </form>

      <h2>Day weights (${weekLbl})</h2>
      <form data-form="weights" class="card">
        <div class="day-grid">${DAYS.map((d, i) => `<label>${d}<input name="w${i}" type="number" step="0.05" min="0" max="10" value="${curW[i]}" required></label>`).join('')}</div>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">Save weights</button>
          <button type="button" class="small" data-do="resetWeights">Reset Mon&ndash;Sat 1, Sun 0.5</button>
        </div>
        <span class="mute">Total: ${fmtW(wSum)} eq-days. Applies from ${weekLbl} onward until changed. 0 = rest day.</span>
      </form>

      <h2>Auto-pause rule (${weekLbl})</h2>
      <form data-form="pauseCfg" class="card">
        <label class="chk-plain"><input type="checkbox" name="enabled"${curPause.enabled ? ' checked' : ''}> Enable auto-pause</label>
        <label class="field">Paused category<select name="targetCat">${pauseTargets.map(c => `<option value="${esc(c)}"${c === curPause.targetCat ? ' selected' : ''}>${esc(name(c))} (${esc(c)})</option>`).join('')}</select></label>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Days active:</div><div class="chk-grid">${DAYS.map((d, i) => `<label class="chk"><input type="checkbox" name="days" value="${i}"${curPause.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}</div></div>
        <label class="chk-plain"><input type="checkbox" name="allDay"${curPause.allDay ? ' checked' : ''}> All day (00:00&ndash;24:00)</label>
        <div class="split-dt">
          <label class="field">Start<input name="startTime" type="time" value="${fmtMin(curPause.startMin)}"${curPause.allDay ? ' disabled' : ''}></label>
          <label class="field">End<input name="endTime" type="time" value="${fmtMin(Math.min(1440, curPause.endMin)) === '24:00' ? '23:59' : fmtMin(curPause.endMin)}"${curPause.allDay ? ' disabled' : ''}></label>
        </div>
        <label class="chk-plain"><input type="checkbox" name="defaultPauses"${curPause.defaultPauses ? ' checked' : ''}> Pause target by default for categories without an explicit flag</label>
        <label class="field">Apply scope<select name="scope">
          <option value="week">From week of ${weekLbl} onward</option>
          <option value="all">Apply to all history</option>
        </select></label>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">Save rule</button>
          <button type="button" class="small" data-do="resetPauseCfg">Reset Mon&ndash;Fri 09&ndash;18</button>
        </div>
        <span class="mute">Active rule: ${esc(curPause.enabled ? `subtracts from ${name(curPause.targetCat)} \u00B7 ${pauseWindowLabel(curPause)}` : 'disabled')}.</span>
      </form>

      <h2>Countdown alarms</h2>
      ${alarmDefs.map(a => `<div class="card row-nowrap">
        <div class="row-main"><b>${ALARM_ICON} ${esc(a.name || fmtDurShort(a.durationSec))}</b>
          <div class="mute">${esc(alarmSummary(a))} &middot; snooze ${fmtDurShort(a.snoozeSec)}</div>
        </div>
        <div class="row-side">
          <button type="button" class="small" data-do="startAlarm" data-id="${esc(a.id)}">Start</button>
          <button type="button" class="small" data-do="editAlarm" data-id="${esc(a.id)}">Edit</button>
          <button type="button" class="small" data-do="dropAlarm" data-id="${esc(a.id)}">&times;</button>
        </div>
      </div>`).join('')}
      <form data-form="alarm" class="card">
        <input name="name" placeholder="Alarm label (e.g. Focus sprint)" maxlength="40" required>
        <div class="field-grid-2">
          <label class="field">Minutes<input name="minutes" type="number" min="0" max="1440" value="25" required></label>
          <label class="field">Seconds<input name="seconds" type="number" min="0" max="59" value="0" required></label>
          <label class="field">Snooze (min)<input name="snoozeMin" type="number" step="any" min="0.5" max="120" value="5" required></label>
          <label class="field">Auto-fire<select name="triggerOn">
            <option value="manual">Manual / Stop rule</option>
            <option value="start">When starting timer</option>
            <option value="stop">When stopping timer</option>
          </select></label>
        </div>
        <label class="field">Matching timer (if Auto-fire)<select name="cat"><option value="*">Any timer (*)</option>${options(all, name)}</select></label>
        <div class="chk-grid">
          <label class="chk"><input type="checkbox" name="sound" checked> Sound chime</label>
          <label class="chk"><input type="checkbox" name="vibrate" checked> Vibrate</label>
        </div>
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">Add alarm</button>
          <button type="button" class="small" data-do="testSound">Test sound</button>
          ${'Notification' in window && Notification.permission !== 'granted' ? '<button type="button" class="small" data-do="reqNotify">Enable notifications</button>' : ''}
        </div>
      </form>

      <h2>Combinations</h2>
      ${combos.map(c => `<div class="card row-nowrap">
        <span class="row-main"><b>${esc(c.name)}</b> <span class="mute">${esc(c.items.map(name).join(' + '))}</span></span>
        <div class="row-side"><button type="button" class="small" data-do="dropCombo" data-id="${esc(c.id)}">Remove</button></div>
      </div>`).join('')}
      <form data-form="combo" class="card">
        <input name="name" placeholder="Combination name" required maxlength="40">
        <div class="chk-grid">${all.map(c => `<label class="chk"><input type="checkbox" name="items" value="${esc(c)}"> ${esc(name(c))}</label>`).join('')}</div>
        <div class="btn-row" style="margin-top:0"><button class="primary" type="submit">Create</button></div>
      </form>`;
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
    const targets = ['IndexedDB'].concat(backupStatus.opfsSupported ? ['OPFS'] : []).concat(backupStatus.folderState === 'granted' ? [`Folder: ${backupStatus.folderName}`] : []).join(' + ');
    const snapsHtml = backupList.length
      ? backupList.map(b => `<div class="backup-row">
          <div class="row-main">
            <b>${esc(stampOf(b.createdAt))}</b> <span class="pill">${esc(b.reason)}</span>
            <div class="mute num">${b.eventCount} events &middot; ${fmtBytes(b.bytes)}${b.where ? ' &middot; ' + esc(b.where) : ''}</div>
          </div>
          <div class="btn-row tight">
            <button type="button" class="small" data-do="restoreSnap" data-id="${esc(b.id)}" data-mode="merge">Merge</button>
            <button type="button" class="small" data-do="restoreSnap" data-id="${esc(b.id)}" data-mode="replace">Replace</button>
            <button type="button" class="small" data-do="downloadSnap" data-id="${esc(b.id)}">JSON</button>
          </div>
        </div>`).join('')
      : '<div class="mute">No snapshots yet. Tap &ldquo;Back up now&rdquo; or record an event.</div>';

    const folderBlock = backupStatus.folderSupported
      ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--line)">
          <div class="mute">Local folder mirror (optional): ${backupDirHandle ? `<b>${esc(backupStatus.folderName)}</b> (${esc(backupStatus.folderState)})` : 'not linked'}</div>
          <div class="btn-row">
            <button type="button" class="small" data-do="linkFolder">${backupDirHandle ? 'Change folder' : 'Link local folder'}</button>
            ${backupDirHandle && backupStatus.folderState !== 'granted' ? '<button type="button" class="small" data-do="grantFolder">Reconnect folder</button>' : ''}
            ${backupDirHandle ? '<button type="button" class="small" data-do="unlinkFolder">Unlink</button>' : ''}
          </div>
        </div>`
      : `<div class="mute" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--line)">Optional local folder mirroring isn&rsquo;t supported on this browser; IndexedDB${backupStatus.opfsSupported ? ' + OPFS' : ''} auto-backup is active.</div>`;

    return `${renderRecoveryBanner()}
      <h2>Sync</h2>
      <form data-form="settings" class="card">
        <input name="url" type="url" placeholder="Apps Script web app URL" value="${esc(conf('url'))}">
        <div class="form-row">
          <input name="key" type="password" placeholder="Secret key" value="${esc(conf('key'))}">
          <input name="device" placeholder="Device name (iphone, mac...)" value="${esc(conf('device'))}" maxlength="20">
        </div>
        <div class="btn-row" style="margin-top:0"><button class="primary" type="submit">Save</button></div>
      </form>

      <h2>Storage protection</h2>
      <div class="card">
        <div>${pStatus}</div>
        ${estLine}
        <div class="btn-row"><button type="button" class="small" data-do="reqPersist">Request persistent storage</button></div>
        <p class="mute" style="margin-bottom:0">On iPhone/Safari, installing to the Home Screen and syncing regularly protects your history from browser cleanup.</p>
      </div>

      <h2>Auto-backup to persistent storage</h2>
      <div class="card">
        <label class="chk-plain"><input type="checkbox" id="autobackup-toggle"${backupStatus.enabled ? ' checked' : ''}> Automatically back up changes to persistent storage</label>
        <div class="stat mute">Targets: <b>${esc(targets)}</b></div>
        <div class="stat mute num">Last backup: ${esc(stampOf(backupStatus.lastBackupAt))}${backupStatus.lastEventCount ? ` (${backupStatus.lastEventCount} events)` : ''}</div>
        ${backupStatus.lastError ? `<div class="warnText" style="margin-top:4px">${esc(backupStatus.lastError)}</div>` : ''}
        <div class="btn-row">
          <button type="button" class="primary small" data-do="backupNow">Back up now</button>
          <button type="button" class="small" data-do="export">Export JSON file</button>
        </div>
        ${folderBlock}
      </div>

      <h2>Saved auto-backup snapshots (${backupList.length})</h2>
      <div class="card">${snapsHtml}</div>
      <p class="mute">Keeps up to ${MAX_ROLLING_BACKUPS} recent snapshots + ${MAX_DAILY_BACKUPS} daily snapshots automatically (secret sync key is never saved in backups).</p>

      <h2>Restore from JSON file</h2>
      <div class="card">
        <p class="mute" style="margin-top:0">${events.length} events on this device, ${events.filter(e => e.pending).length} waiting to sync.</p>
        <form data-form="restore">
          <label class="field">Backup JSON file<input name="file" type="file" accept="application/json,.json" required></label>
          <label class="field">Mode<select name="mode">
            <option value="merge">Merge (add missing events, safe)</option>
            <option value="replace">Replace all local events (takes safety backup first)</option>
          </select></label>
          <div class="btn-row" style="margin-top:0"><button class="small" type="submit">Restore backup</button></div>
          <span class="mute">Accepts v3/v4/v5 backups and legacy event arrays.</span>
        </form>
      </div>`;
  }
};

function updateSummaryLive() {
  if (tab !== 'Summary' || !summaryCache) return;
  const now = Date.now();
  if (dayIndex(now) !== summaryCache.day) { refresh(); return; }
  const liveMap = new Map();
  document.querySelectorAll('[data-live]').forEach(el => liveMap.set(el.dataset.live, el));
  const asof = liveMap.get('__asof');
  if (asof) asof.textContent = `As of ${clock(now)}`;
  if (!Object.keys(state.running).length || !summaryCache.full.isThisWeek) return;

  const ivs = intervals(summaryCache.liveState, now);
  const s = summarize(summaryCache.liveState, now, summaryCache.week, ivs, summaryCache.carryCache);
  const set = (k, field, text) => { const el = liveMap.get(`${k}:${field}`); if (el) el.textContent = text; };
  const setHtml = (k, field, html) => { const el = liveMap.get(`${k}:${field}`); if (el) el.innerHTML = html; };
  const patch = (r, key) => {
    const totalGoal = r.target + r.carry;
    const bar = liveMap.get(`${key}:bar`);
    if (bar) bar.style.width = `${Math.min(100, r.done / (totalGoal || 1) * 100)}%`;
    set(key, 'done', hours(r.done));
    set(key, 'left', hours(r.left));
    set(key, 'tdone', hours(r.doneToday));
    set(key, 'ttgt', hours(r.todayTarget));
    setHtml(key, 'tleft', s.todayWeight === 0 ? ' (rest day)' : r.todayLeft > SEC_EPS ? ` &middot; <b>${hours(r.todayLeft)}</b> left today` : ' &middot; <b class="okText">done today</b>');
    set(key, 'pd', r.perDay != null ? `${hours(r.perDay)}/eq` : '\u2014');
    set(key, 'eqdays', eqDaysText(s));
    set(key, 'sp', `${hours(r.startPacePerUnit)}/eq`);
    const p = paceDeltaText(r.startPacePerUnit, r.basePerUnit);
    const spd = liveMap.get(`${key}:spd`);
    if (spd) { spd.textContent = ` \u00B7 ${p.text}`; spd.className = p.cls; }
    const pill = statusPill(Object.assign({ kind: 'total' }, r), s);
    const pel = liveMap.get(`${key}:pill`);
    if (pel) { pel.textContent = pill.text; pel.className = `pill ${pill.cls}`; }
    if (s.weightAfterToday > 0) set(key, 'next', `${hours(r.nextPacePerUnit)}/eq`);
    r.byDay.forEach(d => {
      set(key, `d${d.wd}a`, hours(d.actual));
      const df = liveMap.get(`${key}:d${d.wd}f`);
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
  $('#nav').innerHTML = Object.keys(screens).map(t => `<button type="button" data-tab="${t}" class="${t === tab ? 'on' : ''}">${t}</button>`).join('');
  updateAlarmsLive();
}

function dialog(html) {
  const d = $('#dialog');
  d.innerHTML = html + '<div class="dlg-foot"><button type="button" class="small" data-do="close">Close</button></div>';
  if (!d.open) d.showModal();
}

function closeDialog() {
  const d = $('#dialog');
  if (d && d.open) d.close();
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

function applyRestoreObject(parsed, mode) {
  const rawEvents = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.events) ? parsed.events : null);
  const valid = validateEventsArray(rawEvents);
  if (!valid) { toast('Backup format not recognized.'); return false; }
  if (mode === 'replace') {
    pendingRestore = { mode, events: valid, activeAlarms: parsed && Array.isArray(parsed.activeAlarms) ? parsed.activeAlarms : null };
    dialog(`<div class="dlg-title">Replace all local data?</div>
      <p class="mute">This replaces <b>${events.length}</b> local events with <b>${valid.length}</b> events from the backup. A safety snapshot will be saved first.</p>
      <div class="btn-row"><button type="button" class="danger" data-do="confirmRestore">Replace now</button></div>`);
    return true;
  }
  const existingIds = new Set(events.map(e => e.id));
  const added = valid.filter(e => !existingIds.has(e.id)).map(e => conf('url') ? Object.assign({}, e, { pending: 1 }) : e);
  if (!added.length) { toast('No new events found in backup.'); return true; }
  return save(added).then(() => {
    events = events.concat(added);
    recoveryCandidate = null;
    scheduleAutoBackup('auto');
    refresh(); sync();
    toast(`Merged ${added.length} new event${added.length === 1 ? '' : 's'}.`);
    return true;
  });
}

const actions = {
  start: b => tap('start', b.dataset.cat),
  stop: b => tap('stop', b.dataset.cat),
  stopOnly: b => tap('stop', b.dataset.cat),
  runRule: b => {
    const r = state.stopRules[b.dataset.id];
    const targetCat = b.dataset.cat || (r && r.cat) || '';
    if (r && !r.archived) stopWithRules(targetCat, [r]);
  },
  quickSwitch: b => {
    const fromCat = b.dataset.cat;
    const targets = liveCats().filter(c => c !== fromCat);
    if (!targets.length) return toast('Add another category first.');
    dialog(`<div class="dlg-title">Stop ${esc(name(fromCat))} &amp; start&hellip;</div>
      <form data-form="quickSwitch" data-from="${esc(fromCat)}">
        <label class="field">Start timer<select name="toCat">${options(targets, name)}</select></label>
        <label class="chk-plain"><input type="checkbox" name="saveRule"> Save as reusable Stop &amp; Trigger button on Home</label>
        <input name="label" placeholder="Optional button label" maxlength="40">
        <div class="btn-row" style="margin-top:0">
          <button class="primary" type="submit">${STOP_ICON} Stop &amp; ${PLAY_ICON} Start</button>
        </div>
      </form>`);
  },
  pick: b => {
    const c = b.dataset.cat, subs = liveCats().filter(x => x.startsWith(c + '.'));
    if (!subs.length) return tap('start', c);
    dialog(`<div class="dlg-title">Start ${esc(name(c))}</div>
      <div class="dlg-list">${[c, ...subs].map(x => `<button type="button" data-do="start" data-cat="${esc(x)}">${esc(name(x))}</button>`).join('')}</div>`);
  },
  startAlarm: b => {
    unlockAudio();
    const a = state.alarms[b.dataset.id];
    if (a && !a.archived) {
      launchAlarm(a, { allowDuplicate: true });
      toast(`${ALARM_ICON} Started ${a.name || fmtDurShort(a.durationSec)} (${fmtDurShort(a.durationSec)})`);
    }
  },
  snoozeAlarm: b => snoozeAlarm(b.dataset.id),
  extendAlarm: b => extendAlarm(b.dataset.id, +b.dataset.sec || 60),
  dismissAlarm: b => dismissAlarm(b.dataset.id),
  testSound: () => { unlockAudio(); playChime(); triggerVibrate(); toast('Chime played.'); },
  reqNotify: async () => {
    try { const p = await Notification.requestPermission(); toast('Notifications: ' + p); render(); }
    catch (_) { toast('Notifications not supported here.'); }
  },
  close: () => { pendingRestore = null; closeDialog(); },
  week: b => { weekShift += +b.dataset.n; render(); },
  weekToday: () => { weekShift = 0; render(); },
  planWeek: b => { planWeekShift += +b.dataset.n; render(); },
  planWeekToday: () => { planWeekShift = 0; render(); },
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
    return record('weights', '', { week: planWeekNow(), weights: DEFAULT_WEIGHTS.slice() });
  },
  resetPauseCfg: () => {
    if (document.activeElement) document.activeElement.blur();
    return record('pause_cfg', '', Object.assign({}, DEFAULT_PAUSE_CFG, { week: planWeekNow() }));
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
    const curPause = pauseCfgFor(state, planWeekNow());
    const pauseChk = c.pausesWork === true || (c.pausesWork == null && curPause.defaultPauses);
    dialog(`<div class="dlg-title">Edit / Move category</div>
      <form data-form="editCat" data-cat="${esc(c.path)}">
        <label class="field">Label<input name="label" value="${esc(c.label || curSlug)}" maxlength="40" required></label>
        <label class="field">Parent group (migrates history, targets &amp; rules)<select name="parent">
          <option value=""${curParent === '' ? ' selected' : ''}>Top level (group)</option>
          ${validParents.map(p => `<option value="${esc(p)}"${p === curParent ? ' selected' : ''}>under ${esc(name(p))}</option>`).join('')}
        </select></label>
        <label class="field">Slug / ID path segment<input name="slug" value="${esc(curSlug)}" maxlength="40" pattern="[a-z0-9-]+" required></label>
        <label class="chk-plain"><input type="checkbox" name="pausesWork"${pauseChk ? ' checked' : ''}> Pauses ${esc(name(curPause.targetCat))} (${esc(pauseWindowLabel(curPause))})</label>
        <label class="chk-plain" id="cat-carry-wrap"${curParent ? ' style="display:none"' : ''}><input type="checkbox" name="carry"${c.carry ? ' checked' : ''}> Carry unfinished hours over</label>
        <label class="chk-plain"><input type="checkbox" name="archived"${c.archived ? ' checked' : ''}> Archive (history is kept)</label>
        <div class="btn-row" style="margin-top:0"><button class="primary" type="submit">Save</button></div>
      </form>
      <div class="mute" style="margin-top:8px">If you move or rename the path slug, paste updated <code>logic.js</code> into Apps Script <code>Logic.gs</code> so the Sheet summary matches.</div>`);
  },
  editAlarm: b => {
    const a = state.alarms[b.dataset.id];
    if (!a) return;
    const all = liveCats();
    const mins = Math.floor(a.durationSec / 60), secs = a.durationSec % 60;
    dialog(`<div class="dlg-title">Edit alarm</div>
      <form data-form="editAlarm" data-id="${esc(a.id)}">
        <input name="name" value="${esc(a.name)}" placeholder="Alarm label" maxlength="40" required>
        <div class="field-grid-2">
          <label class="field">Minutes<input name="minutes" type="number" min="0" max="1440" value="${mins}" required></label>
          <label class="field">Seconds<input name="seconds" type="number" min="0" max="59" value="${secs}" required></label>
          <label class="field">Snooze (min)<input name="snoozeMin" type="number" step="any" min="0.5" max="120" value="${Number((a.snoozeSec / 60).toFixed(2))}" required></label>
          <label class="field">Auto-fire<select name="triggerOn">
            <option value="manual"${a.triggerOn === 'manual' ? ' selected' : ''}>Manual / Stop rule</option>
            <option value="start"${a.triggerOn === 'start' ? ' selected' : ''}>When starting timer</option>
            <option value="stop"${a.triggerOn === 'stop' ? ' selected' : ''}>When stopping timer</option>
          </select></label>
        </div>
        <label class="field">Matching timer<select name="cat"><option value="*"${a.cat === '*' ? ' selected' : ''}>Any timer (*)</option>${all.map(c => `<option value="${esc(c)}"${a.cat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}</select></label>
        <div class="chk-grid">
          <label class="chk"><input type="checkbox" name="sound"${a.sound ? ' checked' : ''}> Sound chime</label>
          <label class="chk"><input type="checkbox" name="vibrate"${a.vibrate ? ' checked' : ''}> Vibrate</label>
        </div>
        <div class="btn-row" style="margin-top:0"><button class="primary" type="submit">Save</button></div>
      </form>`);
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
    dialog(`<div class="dlg-title">Edit Stop &amp; Trigger button</div>
      <form data-form="editStopRule" data-id="${esc(r.id)}">
        <input name="name" value="${esc(r.name)}" placeholder="Button label" maxlength="40">
        <label class="field">Shown on running timer<select name="cat"><option value="*"${r.cat === '*' ? ' selected' : ''}>All running timers (*)</option>${all.map(c => `<option value="${esc(c)}"${r.cat === c ? ' selected' : ''}>${esc(name(c))}</option>`).join('')}</select></label>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Also stop:</div><div class="chk-grid">${all.map(c => `<label class="chk"><input type="checkbox" name="stopCats" value="${esc(c)}"${r.stopCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div></div>
        <div style="width:100%"><div class="mute" style="margin-bottom:4px">Auto-start:</div><div class="chk-grid">${all.map(c => `<label class="chk"><input type="checkbox" name="startCats" value="${esc(c)}"${r.startCats.includes(c) ? ' checked' : ''}> ${esc(name(c))}</label>`).join('')}</div></div>
        <label class="field">Also start alarm<select name="alarmId"><option value="">None</option>${alarmDefs.map(a => `<option value="${esc(a.id)}"${r.alarmId === a.id ? ' selected' : ''}>${esc(a.name || fmtDurShort(a.durationSec))} (${fmtDurShort(a.durationSec)})</option>`).join('')}</select></label>
        <label class="chk-plain"><input type="checkbox" name="showButton"${ruleVisibleOnHome(r) ? ' checked' : ''}> Show as a Stop &amp; Trigger button on Home</label>
        <div class="btn-row" style="margin-top:0"><button class="primary" type="submit">Save</button></div>
      </form>`);
  },
  dropRule: b => {
    const r = state.stopRules[b.dataset.id];
    if (r) record('stop_rule', '', Object.assign({}, r, { archived: true }));
  },
  dropCombo: b => record('combo', '', Object.assign({}, state.combos[b.dataset.id], { archived: true })),
  edit: b => {
    const s = state.sessions.find(x => x.id === b.dataset.id);
    if (!s) return;
    dialog(`<div class="dlg-title">${esc(name(s.cat))}</div>
      <form data-form="editSession" data-id="${esc(s.id)}">
        <div class="mute">Start (Asia/Jakarta, HH:MM:SS)</div>
        <div class="split-dt">
          <input name="startDate" type="date" value="${dateOf(s.start)}" required>
          <input name="startTime" type="text" inputmode="numeric" placeholder="HH:MM:SS" value="${clock(s.start)}" required>
        </div>
        <div class="btn-row" style="margin-top:0"><button type="button" class="small" data-fill-now="start">Set start to now</button></div>
        <div class="mute" style="margin-top:4px">End (leave empty if still running)</div>
        <div class="split-dt">
          <input name="endDate" type="date" value="${s.end == null ? '' : dateOf(s.end)}">
          <input name="endTime" type="text" inputmode="numeric" placeholder="HH:MM:SS" value="${s.end == null ? '' : clock(s.end)}">
        </div>
        <div class="btn-row" style="margin-top:0">
          <button type="button" class="small" data-fill-now="end">Set end to now</button>
          <button type="button" class="small" data-clear-end="1">Clear (running)</button>
        </div>
        <div id="edit-dur-preview" class="mute num">Duration: ${hours(((s.end == null ? Date.now() : s.end) - s.start) / 3600000)}${s.end == null ? ' (running)' : ''}</div>
        <div class="btn-row">
          <button class="primary" type="submit">Save</button>
          <button class="danger" type="submit" name="del" value="1" formnovalidate>Delete session</button>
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
      } else { toast('Persistent storage API unavailable.'); }
    } catch (err) { toast('Error: ' + err.message); }
  },
  backupNow: async () => {
    const ok = await runAutoBackup('manual', { force: true, requestFolderPerm: true });
    toast(ok ? `Backup saved (${events.length} events \u2192 ${backupStatus.lastWhere}).` : ('Backup failed: ' + (backupStatus.lastError || 'unknown')));
    render();
  },
  linkFolder: async () => {
    if (typeof window.showDirectoryPicker !== 'function') return toast('Folder picker not supported here.');
    try {
      const h = await window.showDirectoryPicker({ mode: 'readwrite' });
      backupDirHandle = h;
      await metaSet('backupDirHandle', h);
      await checkFolderPermission(false);
      await runAutoBackup('manual', { force: true });
      render();
      toast('Linked folder: ' + h.name);
    } catch (err) {
      if (err && err.name !== 'AbortError') toast('Folder link cancelled: ' + err.message);
    }
  },
  grantFolder: async () => {
    const ok = await checkFolderPermission(true);
    if (ok) { await runAutoBackup('manual', { force: true }); toast('Folder reconnected.'); }
    render();
  },
  unlinkFolder: async () => {
    backupDirHandle = null;
    backupStatus.folderName = '';
    backupStatus.folderState = 'none';
    await metaDel('backupDirHandle');
    render();
    toast('Local folder unlinked.');
  },
  restoreSnap: async b => {
    const parsed = await loadSnapshotObject(b.dataset.id);
    if (!parsed) return toast('Could not load snapshot.');
    applyRestoreObject(parsed, b.dataset.mode || 'merge');
  },
  downloadSnap: async b => {
    const parsed = await loadSnapshotObject(b.dataset.id);
    if (!parsed) return toast('Could not load snapshot.');
    const ts = parsed.exportedAt ? dateOf(parsed.exportedAt) : dateOf(Date.now());
    downloadJsonFile(JSON.stringify(parsed, null, 2), `time-tracker-snapshot-${ts}.json`);
  },
  recoverFromCandidate: async () => {
    if (!recoveryCandidate) return;
    const key = recoveryCandidate.source === 'opfs' ? '__opfs__' : recoveryCandidate.id;
    const parsed = await loadSnapshotObject(key);
    if (!parsed) return toast('Could not read recovery backup.');
    applyRestoreObject(parsed, 'merge');
  },
  dismissRecovery: () => { recoveryCandidate = null; render(); },
  export: () => {
    const payload = buildBackupPayload();
    downloadJsonFile(JSON.stringify(payload, null, 2), `time-tracker-backup-${dateOf(Date.now())}.json`);
    toast(`Exported ${events.length} events.`);
  },
  confirmRestore: async () => {
    const data = pendingRestore;
    pendingRestore = null;
    closeDialog();
    if (!data || data.mode !== 'replace') return;
    if (events.length) await runAutoBackup('pre-restore', { force: true });
    const cleaned = data.events.map(e => conf('url') ? Object.assign({}, e, { pending: 1 }) : e);
    await replaceAllEvents(cleaned);
    events = cleaned;
    recoveryCandidate = null;
    if (conf('url')) { conf('cursor', 0); conf('lastSync', ''); }
    if (Array.isArray(data.activeAlarms)) { activeAlarms = data.activeAlarms; saveActiveAlarms(); }
    await runAutoBackup('auto', { force: true });
    refresh(); sync();
    toast(`Restored ${cleaned.length} events (safety backup saved first).`);
  }
};

const forms = {
  cat: (f, d) => {
    const slug = d.get('label').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const parent = d.get('parent'), path = parent ? parent + '.' + slug : slug;
    if (!slug) { toast('Use letters or numbers in the name.'); return false; }
    if (state.cats[path] && !state.cats[path].archived) { toast('That name already exists.'); return false; }
    return record('cat', path, { label: d.get('label').trim(), pausesWork: !matches(path, pauseCfgFor(state, planWeekNow()).targetCat) });
  },
  editCat: async (f, d) => {
    const from = f.dataset.cat;
    const label = d.get('label').trim();
    const parent = (d.get('parent') || '').trim();
    const slug = String(d.get('slug') || '').toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) { toast('Use lowercase letters, numbers, or dashes in slug.'); return false; }
    const to = parent ? `${parent}.${slug}` : slug;
    const pausesWork = d.has('pausesWork');
    const carry = parent ? false : d.has('carry');
    const archived = d.has('archived');

    if (to === from) {
      await record('cat', from, { label, pausesWork, carry, archived });
      return true;
    }
    if (matches(to, from)) { toast('Cannot move a category inside itself.'); return false; }
    if (state.cats[to] && !state.cats[to].archived) { toast(`"${to}" already exists.`); return false; }

    const moveEv = await record('move_cat', '', { from, to, label, pausesWork, carry }, { batch: true });
    const ids = [moveEv.id];
    if (archived) {
      const archEv = await record('cat', to, { label, pausesWork, carry, archived: true }, { batch: true });
      ids.push(archEv.id);
    }
    refresh(); sync();
    toast(`Moved ${from} \u2192 ${to}`, 'Undo', () => undoBatch(ids));
    return true;
  },
  weights: (f, d) => {
    const w = DAYS.map((_, i) => +d.get('w' + i));
    if (w.some(x => !isFinite(x) || x < 0)) { toast('Weights must be 0 or greater.'); return false; }
    if (w.reduce((a, b) => a + b, 0) <= 0) { toast('At least one day weight must be > 0.'); return false; }
    return record('weights', '', { week: planWeekNow(), weights: w });
  },
  pauseCfg: (f, d) => {
    const enabled = d.has('enabled');
    const targetCat = String(d.get('targetCat') || '').trim() || 'work';
    const days = d.getAll('days').map(Number).filter(x => isFinite(x) && x >= 0 && x <= 6).sort((a, b) => a - b);
    const allDay = d.has('allDay');
    const curPause = pauseCfgFor(state, planWeekNow());
    const sMin = allDay ? 0 : (parseTimeMin(d.get('startTime')) ?? curPause.startMin);
    const eMin = allDay ? 1440 : (parseTimeMin(d.get('endTime')) ?? curPause.endMin);
    if (!allDay && eMin <= sMin) { toast('End time must be after start time.'); return false; }
    const payload = { enabled, targetCat, days, allDay, startMin: sMin, endMin: eMin, defaultPauses: d.has('defaultPauses') };
    if (d.get('scope') === 'all') payload.allHistory = true;
    else payload.week = planWeekNow();
    return record('pause_cfg', '', payload);
  },
  target: async (f, d) => {
    const key = d.get('key');
    if (!key) return false;
    const hrs = +d.get('hours');
    if (!isFinite(hrs) || hrs < 0 || hrs > 168) { toast('Hours must be 0\u2013168.'); return false; }
    const wk = planWeekNow();
    const scope = d.get('scope') || 'onward';
    if (scope === 'only') {
      const priorActive = targetFor(state.targets[key], wk);
      const nextWk = wk + 7;
      const byWk = state.targets[key] || {};
      const hasNextExplicit = Object.prototype.hasOwnProperty.call(byWk, String(nextWk));
      const ids = [];
      const e1 = await record('target', '', { key, week: wk, hours: hrs }, { batch: true });
      ids.push(e1.id);
      if (!hasNextExplicit) {
        const e2 = await record('target', '', { key, week: nextWk, hours: priorActive == null ? 0 : priorActive }, { batch: true });
        ids.push(e2.id);
      }
      refresh(); sync();
      toast(`Target for ${keyName(key)} set for week of ${weekLabel(wk)} only.`, 'Undo', () => undoBatch(ids));
      return true;
    }
    const e = await record('target', '', { key, week: wk, hours: hrs });
    toast(`Target for ${keyName(key)} set to ${hrs}h from ${weekLabel(wk)} onward.`, 'Undo', () => record('void', '', { ref: e.id }));
    return true;
  },
  carry: (f, d) => d.get('key') && record('carry', '', { key: d.get('key'), week: planWeekNow(), hours: +d.get('hours') }),
  combo: (f, d) => {
    if (!d.getAll('items').length) { toast('Pick at least one item.'); return false; }
    return record('combo', '', { id: newId(), name: d.get('name').trim(), items: d.getAll('items') });
  },
  quickAlarm: (f, d) => {
    unlockAudio();
    const mins = +d.get('minutes');
    if (!isFinite(mins) || mins <= 0) { toast('Enter minutes > 0.'); return false; }
    const lbl = d.get('name').trim() || `${Number(mins.toFixed(1))} min countdown`;
    launchAlarm({ id: '', name: lbl, durationSec: Math.round(mins * 60), snoozeSec: 300, sound: true, vibrate: true }, { allowDuplicate: true });
    toast(`${ALARM_ICON} Started ${lbl}`);
    return true;
  },
  quickSwitch: async (f, d) => {
    const fromCat = f.dataset.from;
    const toCat = d.get('toCat');
    if (!fromCat || !toCat) return false;
    const ruleLabel = (d.get('label') || '').trim() || `Stop \u2192 ${name(toCat)}`;
    const tmpRule = { id: 'quick-' + newId(), name: ruleLabel, cat: fromCat, stopCats: [], startCats: [toCat], alarmId: '', autoOnStop: false, showButton: true, archived: false };
    if (d.has('saveRule')) {
      const saved = Object.assign({}, tmpRule, { id: newId() });
      await record('stop_rule', '', saved, { batch: true });
      await stopWithRules(fromCat, [saved]);
    } else {
      await stopWithRules(fromCat, [tmpRule]);
    }
    return true;
  },
  alarm: (f, d) => {
    const mins = Math.max(0, Math.floor(+d.get('minutes') || 0));
    const secs = Math.max(0, Math.floor(+d.get('seconds') || 0));
    const durationSec = mins * 60 + secs;
    if (durationSec <= 0) { toast('Duration must be at least 1 second.'); return false; }
    const snoozeSec = Math.max(10, Math.round((+d.get('snoozeMin') || 5) * 60));
    return record('alarm', '', {
      id: newId(), name: d.get('name').trim(), durationSec, snoozeSec,
      triggerOn: d.get('triggerOn') || 'manual',
      cat: d.get('triggerOn') === 'manual' ? '' : (d.get('cat') || '*'),
      sound: d.has('sound'), vibrate: d.has('vibrate'), archived: false
    });
  },
  editAlarm: (f, d) => {
    const mins = Math.max(0, Math.floor(+d.get('minutes') || 0));
    const secs = Math.max(0, Math.floor(+d.get('seconds') || 0));
    const durationSec = mins * 60 + secs;
    if (durationSec <= 0) { toast('Duration must be at least 1 second.'); return false; }
    const snoozeSec = Math.max(10, Math.round((+d.get('snoozeMin') || 5) * 60));
    return record('alarm', '', {
      id: f.dataset.id, name: d.get('name').trim(), durationSec, snoozeSec,
      triggerOn: d.get('triggerOn') || 'manual',
      cat: d.get('triggerOn') === 'manual' ? '' : (d.get('cat') || '*'),
      sound: d.has('sound'), vibrate: d.has('vibrate'), archived: false
    });
  },
  stopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats'), alarmId = d.get('alarmId') || '';
    if (!stopCats.length && !startCats.length && !alarmId) { toast('Pick at least one action or alarm.'); return false; }
    const show = d.has('showButton');
    return record('stop_rule', '', {
      id: newId(), name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, alarmId, autoOnStop: false, showButton: show, archived: false
    });
  },
  editStopRule: (f, d) => {
    const stopCats = d.getAll('stopCats'), startCats = d.getAll('startCats'), alarmId = d.get('alarmId') || '';
    if (!stopCats.length && !startCats.length && !alarmId) { toast('Pick at least one action or alarm.'); return false; }
    const show = d.has('showButton');
    return record('stop_rule', '', {
      id: f.dataset.id, name: d.get('name').trim(), cat: d.get('cat') || '*',
      stopCats, startCats, alarmId, autoOnStop: false, showButton: show, archived: false
    });
  },
  editSession: async (f, d, button) => {
    const ref = f.dataset.id;
    if (button && button.name === 'del') {
      const e = await record('edit', '', { ref, deleted: true });
      toast('Session deleted.', 'Undo', () => record('void', '', { ref: e.id }));
      return true;
    }
    const start = parseWibDateTime(d.get('startDate'), d.get('startTime'));
    const end = parseWibDateTime(d.get('endDate'), d.get('endTime'));
    if (start == null || !isFinite(start)) { toast('Invalid start date/time (use HH:MM:SS).'); return false; }
    if (end != null && !isFinite(end)) { toast('Invalid end date/time (use HH:MM:SS).'); return false; }
    if (end != null && end < start) { toast('End is before start.'); return false; }
    const e = await record('edit', '', { ref, start, end });
    toast('Session updated.', 'Undo', () => record('void', '', { ref: e.id }));
    return true;
  },
  settings: (f, d) => {
    if (d.get('url').trim() !== conf('url')) { conf('cursor', 0); conf('lastSync', ''); }
    ['url', 'key', 'device'].forEach(k => conf(k, d.get(k).trim()));
    toast('Saved.'); sync();
    return true;
  },
  restore: async (f, d) => {
    const file = d.get('file');
    const mode = d.get('mode') || 'merge';
    if (!file || !file.size || !file.text) { toast('Pick a backup JSON file.'); return false; }
    let parsed;
    try { parsed = JSON.parse(await file.text()); }
    catch (_) { toast('Invalid JSON file.'); return false; }
    return applyRestoreObject(parsed, mode);
  }
};

document.addEventListener('click', e => {
  unlockAudio();
  const fillBtn = e.target.closest('[data-fill-now]');
  if (fillBtn) {
    const f = fillBtn.closest('form');
    const now = Date.now();
    if (fillBtn.dataset.fillNow === 'start') { f.startDate.value = dateOf(now); f.startTime.value = clock(now); }
    else { f.endDate.value = dateOf(now); f.endTime.value = clock(now); }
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
    const closesBefore = b.dataset.do === 'start' || b.dataset.do === 'close';
    if (closesBefore && b.closest('dialog')) closeDialog();
    actions[b.dataset.do](b);
  }
});

document.addEventListener('change', async e => {
  if (e.target.id === 'hist-filter') { historyCat = e.target.value; historyLimit = 150; render(); }
  if (e.target.id === 'autobackup-toggle') {
    backupStatus.enabled = !!e.target.checked;
    await metaSet('autobackupEnabled', backupStatus.enabled);
    if (backupStatus.enabled && events.length) runAutoBackup('manual');
    toast(backupStatus.enabled ? 'Auto-backup enabled.' : 'Auto-backup paused.');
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

document.addEventListener('submit', async e => {
  e.preventDefault();
  unlockAudio();
  const f = e.target, d = new FormData(f);
  const inDialog = !!f.closest('dialog');
  if (document.activeElement) document.activeElement.blur();
  const res = await forms[f.dataset.form](f, d, e.submitter);
  if (res !== false && inDialog) closeDialog();
});

setInterval(() => {
  document.querySelectorAll('[data-since]').forEach(el => { el.textContent = elapsed(Date.now() - el.dataset.since); });
  updateSummaryLive();
  checkAlarms();
}, 1000);
setInterval(sync, 60000);
addEventListener('online', sync);
addEventListener('offline', paintSync);
addEventListener('pagehide', () => flushAutoBackup('background'));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushAutoBackup('background');
  else { refresh(); sync(); checkAlarms(); }
});

activeAlarms = loadActiveAlarms();
openDb().then(async () => {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await checkStorageStatus();
  await initAutoBackup();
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
