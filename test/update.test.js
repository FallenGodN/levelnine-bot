'use strict';
const test = require('node:test');
require('../src/config').defaultBonusTiers = []; // тести задають умови бонусів самі
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { open } = require('../src/db');
const T = require('../src/time');
const E = require('../src/employees');
const S = require('../src/shifts');
const P = require('../src/payroll');
const { createUpdater } = require('../src/updater');
const { createScheduler } = require('../src/scheduler');
const { monthWorkbook, monthXlsx } = require('../src/export');

const at = (date, time) => new Date(T.kyivToIso(date, time));

/** git-заглушка: HEAD і origin/main задаються тестом. */
function fakeGit(state) {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(' ');
    if (cmd === 'git' && a.startsWith('log -1')) return `${state.head.slice(0, 7)}|2026-09-30|latest commit`;
    if (cmd === 'git' && a.startsWith('fetch')) { if (state.offline) throw Object.assign(new Error('fetch'), { stderr: 'fatal: unable to access' }); return ''; }
    if (cmd === 'git' && a === 'rev-parse HEAD') return state.head;
    if (cmd === 'git' && a === 'rev-parse origin/master') return state.remote;
    if (cmd === 'git' && a === 'rev-parse origin/main') return state.remote;
    if (cmd === 'git' && a.startsWith('log --oneline')) return state.changes.join('\n');
    if (cmd === 'git' && a.startsWith('pull')) { state.head = state.remote; if (state.newLock) fs.writeFileSync(path.join(state.root, 'package-lock.json'), state.newLock); return ''; }
    if (/npm/.test(cmd)) return 'installed';
    throw new Error('unexpected ' + cmd + ' ' + a);
  };
  return { exec, calls };
}
function gitRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ln9up-'));
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'package-lock.json'), 'lock-v1');
  return root;
}

test('updater: version, check behind/up-to-date, apply pulls and installs deps only when the lock changed', async () => {
  const root = gitRoot();
  const state = { root, head: 'aaaaaaa111', remote: 'bbbbbbb222', changes: ['bbbbbbb fix late alert', 'ccccccc excel export'], newLock: null };
  const g = fakeGit(state);
  const u = createUpdater({ exec: g.exec, root, log: { log() {} } });
  assert.strictEqual((await u.version()).text, 'aaaaaaa · 2026-09-30');
  const c = await u.check();
  assert.deepStrictEqual([c.ok, c.behind, c.local, c.remote, c.changes.length], [true, true, 'aaaaaaa', 'bbbbbbb', 2]);
  const r = await u.apply();
  assert.deepStrictEqual([r.ok, r.updated, r.from, r.deps], [true, true, 'aaaaaaa', false]);
  assert.ok(!g.calls.some((c) => /npm/.test(c[0])));
  assert.strictEqual((await u.check()).behind, false);
  assert.strictEqual((await u.apply()).updated, false);
  // lock changes → npm install
  state.remote = 'ddddddd333'; state.newLock = 'lock-v2';
  const r2 = await u.apply();
  assert.deepStrictEqual([r2.ok, r2.deps], [true, true]);
  assert.ok(g.calls.some((c) => /npm/.test(c[0]) && c.includes('install')));
  // offline → honest failure, no crash
  state.offline = true;
  const c3 = await u.check();
  assert.strictEqual(c3.ok, false); assert.match(c3.reason, /unable to access/);
  const noGit = createUpdater({ exec: g.exec, root: os.tmpdir() });
  assert.strictEqual((await noGit.check()).ok, false);
});

test('updater: a commit made in the folder after start still counts as an update (no pull needed)', async () => {
  const root = gitRoot();
  const state = { root, head: 'aaaaaaa111', remote: 'aaaaaaa111', changes: [] };
  const g = fakeGit(state);
  const u = createUpdater({ exec: g.exec, root, log: { log() {} } });
  assert.strictEqual((await u.check()).behind, false);
  // someone commits + pushes from this very folder: HEAD moves together with origin
  state.head = 'bbbbbbb222'; state.remote = 'bbbbbbb222'; state.changes = ['bbbbbbb local commit'];
  const c = await u.check();
  assert.deepStrictEqual([c.behind, c.local, c.remote], [true, 'aaaaaaa', 'bbbbbbb']);
  const r = await u.apply();
  assert.deepStrictEqual([r.ok, r.updated, r.from, r.to], [true, true, 'aaaaaaa', 'bbbbbbb']);
  assert.ok(!g.calls.some((c) => c[1] === 'pull'));
});

function harness() {
  const db = open(':memory:');
  E.link(db, E.owner(db).id, 1000, null); E.link(db, 1, 2001, null);
  db.setting('admin_chat_id', '-5');
  const sent = [];
  const api = { sendMessage: async (chat_id, text) => { sent.push({ chat_id, text }); return { message_id: sent.length }; }, sendDocument: async () => ({ message_id: 1 }) };
  const { createNotifier } = require('../src/notify');
  const notify = createNotifier({ api, db });
  return { db, sent, notify, api };
}

test('scheduler: late-check-in alert once per day, toggle, weekend window', async () => {
  const h = harness();
  const sch = createScheduler({ db: h.db, notify: h.notify, api: h.api });
  let r = await sch.tick(at('2026-09-21', '08:59')); // Monday, gym opens 08:00, alert at 09:00
  assert.strictEqual(r.late, false);
  r = await sch.tick(at('2026-09-21', '09:00'));
  assert.strictEqual(r.late, true);
  assert.match(h.sent[h.sent.length - 1].text, /ще не відмітились: Юлія, Юліанна, Яна, Софія/);
  r = await sch.tick(at('2026-09-21', '09:30'));
  assert.strictEqual(r.late, false); // once
  // Sunday opens 09:00 → 10:00; Юлія checked in → the other three
  S.start(h.db, E.byId(h.db, 1), at('2026-09-27', '09:10'));
  r = await sch.tick(at('2026-09-27', '10:00'));
  assert.strictEqual(r.late, true);
  assert.match(h.sent[h.sent.length - 1].text, /не відмітились: Юліанна, Яна, Софія$/);
  h.db.setting('late_alert', '0');
  r = await sch.tick(at('2026-09-28', '10:00'));
  assert.strictEqual(r.late, false);
});

test('scheduler: reminder at 21:50 to those still on shift, then auto-close at 22:20, owner notified', async () => {
  const h = harness();
  const sch = createScheduler({ db: h.db, notify: h.notify, api: h.api });
  S.start(h.db, E.byId(h.db, 1), at('2026-09-21', '08:00'));
  let r = await sch.tick(at('2026-09-21', '21:49'));
  assert.strictEqual(r.reminded.length, 0);
  r = await sch.tick(at('2026-09-21', '21:50'));
  assert.strictEqual(r.reminded.length, 1);
  const dm = h.sent.find((s) => s.chat_id === 2001);
  assert.match(dm.text, /Ви на зміні з 08:00[\s\S]*🔴 Пішла[\s\S]*22:20/);
  r = await sch.tick(at('2026-09-21', '22:00'));
  assert.strictEqual(r.reminded.length, 0);
  r = await sch.tick(at('2026-09-21', '22:20'));
  assert.strictEqual(r.closed.length, 1);
  assert.strictEqual(h.sent.filter((s) => s.chat_id === 2001).length, 1);
  // group AND owner get the auto-close event
  const auto = h.sent.filter((s) => /закрито автоматично о 22:20/.test(s.text));
  assert.deepStrictEqual(auto.map((s) => s.chat_id).sort(), [-5, 1000]);
  assert.match(auto[0].text, /14 год 20 хв/);
});

test('scheduler: update tick applies an update, notifies the group and restarts', async () => {
  const h = harness();
  const root = gitRoot();
  const state = { root, head: 'aaaaaaa111', remote: 'bbbbbbb222', changes: ['bbbbbbb better menu'] };
  const g = fakeGit(state);
  const updater = createUpdater({ exec: g.exec, root, log: { log() {} } });
  let restarted = 0;
  const sch = createScheduler({ db: h.db, notify: h.notify, api: h.api, updater, restart: () => { restarted++; }, updateEveryMin: 10 });
  let r = await sch.tick(at('2026-09-21', '12:00'));
  assert.strictEqual(r.updated, true);
  assert.match(h.sent[h.sent.length - 1].text, /Бот оновлено aaaaaaa → bbbbbbb[\s\S]*better menu/);
  await new Promise((res) => setTimeout(res, 900));
  assert.strictEqual(restarted, 1);
  // within 10 minutes: no re-check; after: up to date
  r = await sch.tick(at('2026-09-21', '12:05'));
  assert.strictEqual(r.updated, false);
  r = await sch.tick(at('2026-09-21', '12:11'));
  assert.strictEqual(r.updated, false);
});

test('export: monthly workbook has five sheets with hours, bonuses, fines, revenue', () => {
  const h = harness();
  const V = require('../src/revenue');
  const yu = E.byId(h.db, 1); const own = E.owner(h.db).id;
  S.start(h.db, yu, at('2026-09-01', '09:00')); S.end(h.db, yu, at('2026-09-01', '15:00'));
  S.start(h.db, yu, at('2026-09-02', '09:00')); S.end(h.db, yu, at('2026-09-02', '19:30'));
  P.addLedger(h.db, { emp_id: yu.id, type: 'advance', amount: 700, comment: 'на ліки', admin_id: own, idem_key: 'x', ref_date: '2026-09-02' });
  P.addLedger(h.db, { emp_id: yu.id, type: 'fine', amount: 100, comment: 'запізнення', admin_id: own, idem_key: 'y', ref_date: '2026-09-02' });
  V.setRules(h.db, { split: 'each', tiers: [{ from: 10000, unit: 'uah', value: 300 }] }, own);
  V.set(h.db, '2026-09-02', 15000, { by: own, author: 'Власник' });
  const XLSX = require('xlsx');
  const wb = monthWorkbook(h.db, '2026-09');
  assert.deepStrictEqual(wb.SheetNames, ['Підсумок', 'Зміни', 'Операції', 'Виручка', 'Звіти']);
  const sum = XLSX.utils.sheet_to_json(wb.Sheets['Підсумок'], { header: 1 });
  //            name    pay            h     min  hours  bonus fines earned adv  pay  balance
  assert.deepStrictEqual(sum[1], ['Юлія', '100 грн/год', 16.5, 990, 1650, 300, 100, 1850, 700, 0, 1150]);
  assert.deepStrictEqual(sum[5].slice(0, 8), ['Разом', '', 16.5, 990, 1650, 300, 100, 1850]);
  assert.deepStrictEqual(sum[7].slice(0, 5), ['Виручка за місяць', '', '', '', 15000]);
  assert.deepStrictEqual(sum[8].slice(4, 6), [1850, '12 % виручки']);
  const sh = XLSX.utils.sheet_to_json(wb.Sheets['Зміни'], { header: 1 });
  assert.deepStrictEqual(sh[2].slice(0, 7), ['02.09.2026', 'Юлія', '09:00', '19:30', 630, '10 год 30 хв', 1050]);
  const led = XLSX.utils.sheet_to_json(wb.Sheets['Операції'], { header: 1 });
  assert.deepStrictEqual(led.slice(1).map((r) => [r[1], r[2], r[3]]), [['Юлія', 'аванс', 700], ['Юлія', 'штраф', 100], ['Юлія', 'бонус', 300]]);
  assert.strictEqual(led[3][6], 'так'); // авто-бонус
  const rv = XLSX.utils.sheet_to_json(wb.Sheets['Виручка'], { header: 1 });
  assert.deepStrictEqual(rv[1], ['02.09.2026', 'ср', 15000, 300, 'Власник']);
  const f = monthXlsx(h.db, '2026-09');
  assert.strictEqual(f.name, 'LEVEL_NINE_2026-09.xlsx');
  const back = XLSX.read(f.buffer, { type: 'buffer' });
  assert.strictEqual(back.SheetNames.length, 5);
});

test('daily report: revenue, hours, bonuses, fines, accruals, staff cost; bonuses recalculated before sending', async () => {
  const h = harness();
  const V = require('../src/revenue');
  const sch = createScheduler({ db: h.db, notify: h.notify, api: h.api, now: () => at('2026-09-21', '22:30') });
  const yu = E.byId(h.db, 1); const yl = E.byId(h.db, 2); const own = E.owner(h.db).id;
  V.setRules(h.db, { split: 'each', tiers: [{ from: 10000, unit: 'uah', value: 200 }] }, own);
  S.start(h.db, yu, at('2026-09-21', '08:00')); S.end(h.db, yu, at('2026-09-21', '15:00'));
  V.set(h.db, '2026-09-21', 14000, { by: yu.id, author: 'Юлія' });           // виручку внесено, коли працювала лише Юлія
  S.start(h.db, yl, at('2026-09-21', '15:00')); S.end(h.db, yl, at('2026-09-21', '21:30'));
  P.addLedger(h.db, { emp_id: yl.id, type: 'fine', amount: 150, comment: 'запізнення', admin_id: own, idem_key: 'f', ref_date: '2026-09-21' });
  const r = await sch.tick(at('2026-09-21', '22:30'));
  assert.strictEqual(r.daily, true);
  const t = h.sent.filter((s) => /Підсумок дня/.test(s.text)).pop().text;
  assert.match(t, /Виручка:<\/b> 14 000 грн · внесла\(в\) Юлія/);
  assert.match(t, /• Юлія — 7 год 00 хв · 700 грн \+ бонус 200 грн = <b>900 грн<\/b>/);
  assert.match(t, /• Юліанна — 6 год 30 хв · 650 грн \+ бонус 200 грн − штраф 150 грн = <b>700 грн<\/b>/);
  assert.match(t, /Години: 13 год 30 хв · за години 1 350 грн · бонуси 400 грн · штрафи 150 грн/);
  assert.match(t, /Витрати на персонал за день: 1 600 грн<\/b> \(11 % виручки\)/);
  // без виручки — попередження
  const r2 = await sch.tick(at('2026-09-22', '22:30'));
  assert.strictEqual(r2.daily, true);
  assert.match(h.sent.filter((s) => /Підсумок дня 22\.09/.test(s.text)).pop().text, /Виручка:<\/b> ⚠️ не внесено/);
});
