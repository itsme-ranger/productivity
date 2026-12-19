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

// auto break, subcategory rollup, combination counted once, pace
let s = run([
  ev('start', 'work', '2026-12-14T09:00'), ev('stop', 'work', '2026-12-14T17:00'),
  ev('start', 'biz.deck', '2026-12-14T10:00'), ev('stop', 'biz.deck', '2026-12-14T11:00'),
], '2026-12-18T12:00');
near(row(s, 'work').done, 7);
near(row(s, 'biz').done, 1);
near(row(s, 'biz.deck').done, 1);
near(row(s, 'combo:c1').done, 1);
assert.strictEqual(s.daysLeft, 3);
near(row(s, 'work').perDay, 33 / 3);
near(s.total.target, 48);
near(s.total.left, 33 + 7);

// sessions split at the week boundary
const late = [ev('start', 'biz', '2026-12-20T23:00'), ev('stop', 'biz', '2026-12-21T01:00')];
near(row(run(late, '2026-12-22T00:00', week), 'biz').done, 1);
near(row(run(late, '2026-12-22T00:00'), 'biz').done, 1);

// carry-over: only for categories that have it on; override wins
const some = [ev('start', 'work', '2026-12-19T09:00'), ev('stop', 'work', '2026-12-19T19:00')];
s = run(some, '2026-12-22T10:00');
near(row(s, 'work').carry, 30);
near(row(s, 'work').left, 70);
near(row(s, 'biz').carry, 0);
s = run(some.concat(ev('carry', '', '2026-12-21T08:00', { key: 'work', week: week + 7, hours: 5 })), '2026-12-22T10:00');
near(row(s, 'work').carry, 5);

// undo and edit
const a = ev('start', 'biz', '2026-12-14T19:00'), b = ev('stop', 'biz', '2026-12-14T20:00');
assert(L.derive([a, b, ev('void', '', '2026-12-14T20:00', { ref: b.id })]).running.biz);
const edited = L.derive([a, ev('edit', '', '2026-12-14T21:00', { ref: a.id, end: at('2026-12-14T19:30') })]);
assert(!edited.running.biz);
assert.strictEqual(L.derive([a, b, ev('edit', '', '2026-12-14T21:00', { ref: a.id, deleted: true })]).sessions.length, 0);

console.log('all logic tests passed');
