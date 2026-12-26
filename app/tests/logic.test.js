const assert = require('assert');
const L = require('../logic.js');

let n = 0;
const at = s => Date.parse(s + '+07:00');
const ev = (action, cat, time, data) => ({ id: 'e' + String(n++).padStart(4, '0'), ts: at(time), device: 't', action, cat, data: data || {} });
const near = (a, b) => assert(Math.abs(a - b) < 1e-6, a + ' != ' + b);
const week = L.weekOf(at('2026-12-14T12:00'));
assert.strictEqual(L.weekLabel(week), '2026-12-14');

const setup = [
  ev('cat', 'work', '2026-12-01T00:00', { carry: true }),
  ev('cat', 'biz', '2026-12-01T00:00', { pausesWork: true }),
  ev('cat', 'biz.deck', '2026-12-01T00:00', { pausesWork: true }),
  ev('target', '', '2026-12-01T00:00', { key: 'work', week: week, hours: 40 }),
  ev('target', '', '2026-12-01T00:00', { key: 'biz', week: week, hours: 8 }),
  ev('target', '', '2026-12-01T00:00', { key: 'biz.deck', week: week, hours: 3 }),
  ev('combo', '', '2026-12-01T00:00', { id: 'c1', name: 'Income', items: ['biz', 'biz.deck'] }),
  ev('target', '', '2026-12-01T00:00', { key: 'combo:c1', week: week, hours: 10 }),
];
const row = (s, key) => s.rows.find(r => r.key === key);
const run = (events, now, w) => L.summarize(L.derive(setup.concat(events)), at(now), w);

// invalid taps are kept and labelled
const taps = [
  ev('start', 'biz', '2026-12-14T19:00'), ev('start', 'biz', '2026-12-14T19:01'),
  ev('stop', 'biz', '2026-12-14T20:00'), ev('stop', 'biz', '2026-12-14T20:01'),
];
const st = L.derive(taps).status;
assert.deepStrictEqual(taps.map(e => st[e.id]), ['ok', 'ignored_already_running', 'ok', 'ignored_not_running']);

// order of arrival does not matter
assert.strictEqual(L.derive(taps.slice().reverse()).sessions.length, 1);

// auto break, subcategory rollup, combination counted once, default weighted pace (Mon-Sat=1, Sun=0.5 => 6.5)
let s = run([
  ev('start', 'work', '2026-12-14T09:00'), ev('stop', 'work', '2026-12-14T17:00'),
  ev('start', 'biz.deck', '2026-12-14T10:00'), ev('stop', 'biz.deck', '2026-12-14T11:00'),
], '2026-12-18T12:00');
near(row(s, 'work').done, 7);
near(row(s, 'biz').done, 1);
near(row(s, 'biz.deck').done, 1);
near(row(s, 'combo:c1').done, 1);
assert.strictEqual(s.daysLeft, 3);
near(s.weekWeight, 6.5);
near(s.weightLeft, 2.5);
near(s.weightAfterToday, 1.5);
near(row(s, 'work').basePerUnit, 40 / 6.5);
near(row(s, 'work').doneBeforeToday, 7);
near(row(s, 'work').doneToday, 0);
near(row(s, 'work').perDay, 33 / 2.5);
near(row(s, 'work').startPacePerUnit, 33 / 2.5);
near(row(s, 'work').todayTarget, 33 / 2.5);
near(row(s, 'work').nextPacePerUnit, 33 / 1.5);
near(row(s, 'work').priorVariance, 7 - (40 / 6.5) * 4);
near(s.total.target, 48);
near(s.total.left, 33 + 7);

// Sunday uses 0.5 weight
const sun = run([
  ev('start', 'work', '2026-12-19T09:00'), ev('stop', 'work', '2026-12-20T01:00'),
  ev('start', 'work', '2026-12-20T01:00'), ev('stop', 'work', '2026-12-20T21:00'),
], '2026-12-20T22:00');
near(sun.daysLeft, 1);
near(sun.weightLeft, 0.5);
near(sun.weightAfterToday, 0);
near(row(sun, 'work').left, 4);
near(row(sun, 'work').todayTarget, 25);
near(row(sun, 'work').todayLeft, 4);
assert.strictEqual(row(sun, 'work').nextPacePerUnit, null);

// Changing targets in a later week never overwrites prior weeks
const tgtChange = [
  ev('target', '', '2026-12-21T08:00', { key: 'work', week: week + 7, hours: 30 }),
];
const priorWk = run(tgtChange, '2026-12-22T12:00', week);
const nextWk = run(tgtChange, '2026-12-22T12:00', week + 7);
near(row(priorWk, 'work').target, 40);
near(row(nextWk, 'work').target, 30);
assert.strictEqual(L.targetEffectiveWeek(L.derive(setup.concat(tgtChange)).targets.work, week), week);
assert.strictEqual(L.targetEffectiveWeek(L.derive(setup.concat(tgtChange)).targets.work, week + 7), week + 7);
assert.strictEqual(L.targetHistory(L.derive(setup.concat(tgtChange)).targets.work).length, 2);

// Configurable day weights repeat across weeks and affect only from effective week onward
const custom = run([
  ev('weights', '', '2026-12-14T08:00', { week: week + 7, weights: [1, 1, 1, 1, 1, 1, 0] }),
], '2026-12-22T12:00');
near(custom.weekWeight, 6);
near(custom.weightLeft, 5);
near(custom.weightAfterToday, 4);
near(row(custom, 'biz').basePerUnit, 8 / 6);
near(row(custom, 'biz').byDay[6].planned, 0);

const prev = run([
  ev('weights', '', '2026-12-14T08:00', { week: week + 7, weights: [1, 1, 1, 1, 1, 1, 0] }),
], '2026-12-22T12:00', week);
near(prev.weekWeight, 6.5);

// Sunday weight = 0 on Sunday avoids division by zero
const sunOff = run([
  ev('weights', '', '2026-12-14T08:00', { week: week, weights: [1, 1, 1, 1, 1, 1, 0] }),
], '2026-12-20T12:00');
assert.strictEqual(row(sunOff, 'work').perDay, null);
assert.strictEqual(row(sunOff, 'work').startPacePerUnit, null);
near(row(sunOff, 'work').todayTarget, 0);
near(row(sunOff, 'work').todayLeft, 0);

// Seconds precision preserved
const secRun = run([
  ev('start', 'biz', '2026-12-15T10:00:00'), ev('stop', 'biz', '2026-12-15T10:00:10'),
], '2026-12-15T10:00:10');
near(row(secRun, 'biz').done, 10 / 3600);
near(row(secRun, 'biz').doneToday, 10 / 3600);

// sessions split at the week boundary
const late = [ev('start', 'biz', '2026-12-20T23:00'), ev('stop', 'biz', '2026-12-21T01:00')];
near(row(run(late, '2026-12-22T00:00', week), 'biz').done, 1);
near(row(run(late, '2026-12-22T00:00'), 'biz').done, 1);

// carry-over
const some = [ev('start', 'work', '2026-12-19T09:00'), ev('stop', 'work', '2026-12-19T19:00')];
s = run(some, '2026-12-22T10:00');
near(row(s, 'work').carry, 30);
near(row(s, 'work').left, 70);
near(row(s, 'biz').carry, 0);
s = run(some.concat(ev('carry', '', '2026-12-21T08:00', { key: 'work', week: week + 7, hours: 5 })), '2026-12-22T10:00');
near(row(s, 'work').carry, 5);

// stop_rule stored, updated by id, and voidable
const r1 = ev('stop_rule', '', '2026-12-14T08:00', { id: 'sr1', name: 'End work', cat: 'work', stopCats: ['biz.deck'], startCats: ['sport'], alarmId: 'al1', autoOnStop: true, showButton: true });
const r2 = ev('stop_rule', '', '2026-12-14T09:00', { id: 'sr1', name: 'End work v2', cat: 'work', stopCats: [], startCats: ['killing-time'], alarmId: '', autoOnStop: false, showButton: true });
let stRules = L.derive([r1, r2]).stopRules.sr1;
assert.strictEqual(stRules.name, 'End work v2');
assert.deepStrictEqual(stRules.startCats, ['killing-time']);
assert.strictEqual(stRules.alarmId, '');
assert.strictEqual(stRules.showButton, true);
stRules = L.derive([r1, r2, ev('void', '', '2026-12-14T09:01', { ref: r2.id })]).stopRules.sr1;
assert.strictEqual(stRules.name, 'End work');
assert.strictEqual(stRules.alarmId, 'al1');

// cat_order and orderedPaths hierarchical sorting
const ord = L.derive(setup.concat([ev('cat_order', '', '2026-12-14T08:00', { orders: { biz: 0, work: 10 } })]));
assert.deepStrictEqual(L.orderedPaths(['work', 'biz', 'biz.deck'], ord.catOrders), ['biz', 'biz.deck', 'work']);

// alarm stored, updated by id, voidable
const al1 = ev('alarm', '', '2026-12-14T08:00', { id: 'al1', name: 'Sprint', durationSec: 1500, snoozeSec: 300, triggerOn: 'start', cat: 'biz.deck', sound: true, vibrate: false });
const al2 = ev('alarm', '', '2026-12-14T08:05', { id: 'al1', name: 'Sprint v2', durationSec: 1800, snoozeSec: 180, triggerOn: 'manual', cat: '', sound: false, vibrate: true });
assert.strictEqual(L.derive([al1, al2]).alarms.al1.durationSec, 1800);
assert.strictEqual(L.derive([al1, al2, ev('void', '', '2026-12-14T08:06', { ref: al2.id })]).alarms.al1.name, 'Sprint');

// move_cat migrates sessions, running timer, cats, targets (winning over archived collision), combos, stop_rules, alarms, catOrders
const moveEv = ev('move_cat', '', '2026-12-15T12:00', { from: 'biz', to: 'side', label: 'Side Biz' });
const movedEvents = setup.concat([
  ev('cat', 'side', '2026-11-20T00:00', { archived: true }),
  ev('target', '', '2026-11-20T00:00', { key: 'side', week: week, hours: 99 }),
  al1, r1,
  ev('cat_order', '', '2026-12-14T08:00', { orders: { biz: 0, work: 10 } }),
  ev('start', 'biz.deck', '2026-12-15T10:00'),
  moveEv,
]);
const mState = L.derive(movedEvents);
assert(mState.cats['side'] && mState.cats['side.deck']);
assert(!mState.cats['biz'] && !mState.cats['biz.deck']);
assert.strictEqual(mState.cats['side'].label, 'Side Biz');
assert(mState.running['side.deck']);
assert(!mState.running['biz.deck']);
assert.strictEqual(mState.sessions[0].cat, 'side.deck');
assert.strictEqual(L.targetFor(mState.targets['side'], week), 8); // moved target wins over stale archived slug
assert.strictEqual(L.targetFor(mState.targets['side.deck'], week), 3);
assert.deepStrictEqual(mState.combos.c1.items, ['side', 'side.deck']);
assert.deepStrictEqual(mState.stopRules.sr1.stopCats, ['side.deck']);
assert.strictEqual(mState.alarms.al1.cat, 'side.deck');
assert.strictEqual(mState.catOrders['side'], 0);
const unmoved = L.derive(movedEvents.concat([ev('void', '', '2026-12-15T12:05', { ref: moveEv.id })]));
assert(unmoved.cats['biz'] && unmoved.running['biz.deck']);

// undo and edit
const a = ev('start', 'biz', '2026-12-14T19:00'), b = ev('stop', 'biz', '2026-12-14T20:00');
assert(L.derive([a, b, ev('void', '', '2026-12-14T20:00', { ref: b.id })]).running.biz);
const edited = L.derive([a, ev('edit', '', '2026-12-14T21:00', { ref: a.id, end: at('2026-12-14T19:30') })]);
assert(!edited.running.biz);
assert.strictEqual(L.derive([a, b, ev('edit', '', '2026-12-14T21:00', { ref: a.id, deleted: true })]).sessions.length, 0);

// edit with end: null clears end and reopens the session into state.running
const reopened = L.derive([a, b, ev('edit', '', '2026-12-14T21:00', { ref: a.id, end: null })]);
assert.strictEqual(reopened.sessions[0].end, null);
assert(reopened.running.biz && reopened.running.biz.id === a.id);

// pause_cfg tests
const pOff = run([
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: false, allHistory: true }),
  ev('start', 'work', '2026-12-14T09:00'), ev('stop', 'work', '2026-12-14T17:00'),
  ev('start', 'biz.deck', '2026-12-14T10:00'), ev('stop', 'biz.deck', '2026-12-14T11:00'),
], '2026-12-18T12:00');
near(row(pOff, 'work').done, 8);

const pCustom = run([
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: true, targetCat: 'biz', days: [5, 6], allDay: true, allHistory: true }),
  ev('cat', 'rest', '2026-12-01T00:00', { pausesWork: true }),
  ev('start', 'biz', '2026-12-19T19:00'), ev('stop', 'biz', '2026-12-19T22:00'),
  ev('start', 'rest', '2026-12-19T20:00'), ev('stop', 'rest', '2026-12-19T21:00'),
], '2026-12-20T12:00');
near(row(pCustom, 'biz').done, 2);

const pWin = run([
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: true, targetCat: 'work', days: [0], allDay: false, startMin: 1200, endMin: 1320, allHistory: true }),
  ev('start', 'work', '2026-12-14T19:00'), ev('stop', 'work', '2026-12-14T22:00'),
  ev('start', 'biz', '2026-12-14T20:30'), ev('stop', 'biz', '2026-12-14T21:00'),
  ev('start', 'biz', '2026-12-14T19:15'), ev('stop', 'biz', '2026-12-14T19:30'),
], '2026-12-18T12:00');
near(row(pWin, 'work').done, 2.5);

const pDef = run([
  ev('cat', 'misc', '2026-12-01T00:00', {}),
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: true, targetCat: 'work', days: [0], allDay: false, startMin: 540, endMin: 1080, defaultPauses: true, allHistory: true }),
  ev('start', 'work', '2026-12-14T09:00'), ev('stop', 'work', '2026-12-14T17:00'),
  ev('start', 'misc', '2026-12-14T10:00'), ev('stop', 'misc', '2026-12-14T10:30'),
], '2026-12-18T12:00');
near(row(pDef, 'work').done, 7.5);

const pWkEvs = [
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: false, week: week + 7 }),
  ev('start', 'work', '2026-12-14T09:00'), ev('stop', 'work', '2026-12-14T17:00'),
  ev('start', 'biz', '2026-12-14T10:00'), ev('stop', 'biz', '2026-12-14T11:00'),
  ev('start', 'work', '2026-12-21T09:00'), ev('stop', 'work', '2026-12-21T17:00'),
  ev('start', 'biz', '2026-12-21T10:00'), ev('stop', 'biz', '2026-12-21T11:00'),
];
near(row(run(pWkEvs, '2026-12-22T12:00', week), 'work').done, 7);
near(row(run(pWkEvs, '2026-12-22T12:00', week + 7), 'work').done, 8);
const pAllHist = pWkEvs.concat([ev('pause_cfg', '', '2026-12-22T09:00', { enabled: false, allHistory: true })]);
near(row(run(pAllHist, '2026-12-22T12:00', week), 'work').done, 8);

const pMove = L.derive(setup.concat([
  ev('pause_cfg', '', '2026-12-14T08:00', { enabled: true, targetCat: 'biz', allHistory: true }),
  ev('pause_cfg', '', '2026-12-14T09:00', { enabled: true, targetCat: 'biz.deck', week: week + 7 }),
  ev('move_cat', '', '2026-12-15T12:00', { from: 'biz', to: 'side' }),
]));
assert.strictEqual(pMove.pauseCfg.targetCat, 'side');
assert.strictEqual(pMove.pauseByWeek[week + 7].targetCat, 'side.deck');

console.log('all logic tests passed');
