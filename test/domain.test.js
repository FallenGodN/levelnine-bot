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
const R = require('../src/reports');
const H = require('../src/help');

function fresh() { return open(':memory:'); }
const byName = (db, n) => db.prepare('SELECT * FROM employees WHERE name = ?').get(n);
const at = (date, time) => new Date(T.kyivToIso(date, time));
const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ln9-')), name);

test('seed: Юлія, Юліанна, Яна, Софія по 100 грн/год, власник без зарплати', () => {
  const db = fresh();
  assert.deepStrictEqual(E.list(db).map((e) => [e.name, e.pay_type, e.rate, e.role]), [
    ['Юлія', 'hourly', 100, 'employee'], ['Юліанна', 'hourly', 100, 'employee'], ['Яна', 'hourly', 100, 'employee'], ['Софія', 'hourly', 100, 'employee'], ['Власник', 'none', 0, 'owner'],
  ]);
});

test('migration: an old daily base becomes hourly, the cleaner is deactivated, new columns exist', () => {
  const file = tmpFile('m.sqlite');
  const Database = require('better-sqlite3');
  const raw = new Database(file);
  raw.exec(`CREATE TABLE employees (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'employee', pay_type TEXT NOT NULL DEFAULT 'daily', rate INTEGER NOT NULL DEFAULT 0, gender TEXT NOT NULL DEFAULT 'f', telegram_id INTEGER UNIQUE, active INTEGER NOT NULL DEFAULT 1, link_code TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    INSERT INTO employees (name, role, pay_type, rate, gender) VALUES ('Юлія','employee','daily',1400,'f'),('Ірина','employee','daily',1400,'f'),('Прибиральник','employee','monthly',12000,'m'),('Власник','owner','none',0,'m');
    CREATE TABLE reports (id INTEGER PRIMARY KEY, emp_id INTEGER, telegram_id INTEGER, author TEXT, date TEXT NOT NULL, kind TEXT NOT NULL, file_id TEXT, file_unique_id TEXT, file_name TEXT, mime TEXT, size INTEGER, local_path TEXT, comment TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    INSERT INTO reports (date, kind, file_id, author) VALUES ('2026-09-21','photo','F','Юлія');`);
  raw.close();
  const db = open(file);
  assert.deepStrictEqual(E.list(db).map((e) => [e.name, e.pay_type, e.rate]), [['Юлія', 'hourly', 100], ['Юліанна', 'hourly', 100], ['Яна', 'hourly', 100], ['Софія', 'hourly', 100], ['Власник', 'none', 0]]);
  assert.strictEqual(E.list(db, { activeOnly: false }).find((e) => e.name === 'Ірина').active, 0); // Ірину прибрано, історія лишилась
  assert.ok(require('fs').readdirSync(require('path').join(require('path').dirname(file), 'backups')).some((f) => /^before-v\d+-/.test(f)));
  assert.strictEqual(E.list(db, { activeOnly: false }).find((e) => e.name === 'Прибиральник').active, 0);
  assert.deepStrictEqual([R.byId(db, 1).category, R.byId(db, 1).status], ['cash', 'new']);
  assert.strictEqual(db.setting('schema_v'), '5');
  db.close();
  const again = open(file);
  assert.strictEqual(E.list(again).length, 5); again.close();
});

test('kyiv time, money with kopecks, hours text', () => {
  assert.strictEqual(T.parts(at('2026-07-01', '08:00')).time, '08:00');
  assert.strictEqual(T.parseDate('21.09.2026'), '2026-09-21');
  assert.strictEqual(T.parseDate('2026-02-30'), null);
  assert.strictEqual(T.parseTime('8:05'), '08:05');
  assert.strictEqual(T.addDays('2026-03-29', 1), '2026-03-30');
  assert.strictEqual(T.money(1400), '1 400 грн');
  assert.strictEqual(T.money(1233.333), '1 233,33 грн');
  assert.strictEqual(T.money(-100), '-100 грн');
  assert.strictEqual(T.money(0.5), '0,50 грн');
  assert.strictEqual(T.hoursText(755), '12 год 35 хв');
  assert.strictEqual(T.hoursText(0), '0 год 00 хв');
});

test('OWNER_TELEGRAM_ID reassigns the owner; EXTRA_ADMINS creates admins without salary', () => {
  const config = require('../src/config');
  const file = tmpFile('o.sqlite');
  config.ownerTelegramId = 111; let db = open(file);
  assert.strictEqual(E.owner(db).telegram_id, 111); db.close();
  config.ownerTelegramId = 222; config.extraAdmins = [{ telegram_id: 947529523, name: 'Максим' }]; db = open(file);
  assert.strictEqual(E.owner(db).telegram_id, 222);
  assert.strictEqual(E.byTelegram(db, 111), null);
  const mx = E.byTelegram(db, 947529523);
  assert.deepStrictEqual([mx.name, mx.role, mx.pay_type], ['Максим', 'coowner', 'none']); // CO_OWNERS: розробник бота має права власника
  assert.deepStrictEqual([E.isOwner(mx), E.isAdmin(mx), E.roleText(mx), E.owner(db).telegram_id], [true, true, 'співвласник (повні права)', 222]);
  assert.doesNotMatch(JSON.stringify(P.monthlyReport(db, '2026-09').rows.map((r) => r.emp.name)), /Максим/);
  db.close(); config.ownerTelegramId = 0; config.extraAdmins = [];
});

test('shift: start, duplicate start, end, pay to the minute', () => {
  const db = fresh(); const yu = byName(db, 'Юлія');
  const r1 = S.start(db, yu, at('2026-09-21', '08:30'));
  assert.strictEqual(r1.dup, false);
  assert.strictEqual(S.start(db, yu, at('2026-09-21', '08:31')).dup, true);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM shifts').get().c, 1);
  assert.strictEqual(P.shiftMinutes(r1.shift, at('2026-09-21', '10:00')), 90);
  assert.strictEqual(P.payFor(yu, 90), 150);
  const e1 = S.end(db, yu, at('2026-09-21', '17:07'));
  assert.strictEqual(P.shiftMinutes(e1.shift), 517);
  assert.strictEqual(P.payFor(yu, 517), 861.67);
  assert.strictEqual(S.end(db, yu, at('2026-09-21', '17:08')).none, true);
  assert.strictEqual(S.start(db, yu, at('2026-09-21', '06:00')).outside, true);
});

test('auto-close at 22:20: not before, exactly at 22:20 of the start date, once; late start closes next day', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const ir = byName(db, 'Юліанна');
  S.start(db, yu, at('2026-09-21', '08:00'));
  S.start(db, ir, at('2026-09-21', '22:30'));
  assert.strictEqual(S.autoClose(db, at('2026-09-21', '22:19')).length, 0);
  const closed = S.autoClose(db, at('2026-09-21', '22:20'));
  assert.strictEqual(closed.length, 1); assert.strictEqual(closed[0].name, 'Юлія');
  assert.strictEqual(T.parts(new Date(closed[0].ended_at)).time, '22:20');
  assert.strictEqual(S.autoClose(db, at('2026-09-21', '23:00')).length, 0);
  assert.strictEqual(S.working(db).length, 1);
  const c2 = S.autoClose(db, at('2026-09-22', '22:20'));
  assert.strictEqual(c2.length, 1); assert.strictEqual(c2[0].name, 'Юліанна');
  assert.strictEqual(T.parts(new Date(c2[0].ended_at)).date, '2026-09-22');
  const s = S.byId(db, closed[0].id);
  assert.strictEqual(s.auto_closed, 1);
  assert.strictEqual(P.shiftMinutes(s), 14 * 60 + 20);
  assert.strictEqual(P.accruedMonth(db, yu, '2026-09'), 1433.33);
});

test('payroll: month totals to the minute, owner excluded, day stats', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const ir = byName(db, 'Юліанна'); const ow = byName(db, 'Власник');
  S.start(db, yu, at('2026-09-01', '09:00')); S.end(db, yu, at('2026-09-01', '15:30'));
  S.start(db, yu, at('2026-09-02', '09:00')); S.end(db, yu, at('2026-09-02', '12:15'));
  S.start(db, yu, at('2026-09-02', '14:00')); S.end(db, yu, at('2026-09-02', '16:00'));
  S.start(db, ir, at('2026-09-04', '20:00')); S.end(db, ir, at('2026-09-05', '01:00'));
  S.start(db, ow, at('2026-09-01', '09:00')); S.end(db, ow, at('2026-09-01', '15:00'));
  assert.strictEqual(P.minutesMonth(db, yu.id, '2026-09'), 705);
  assert.strictEqual(P.accruedMonth(db, yu, '2026-09'), 1175);
  assert.strictEqual(P.accruedMonth(db, ir, '2026-09'), 500);
  assert.strictEqual(P.accruedMonth(db, ow, '2026-09'), 0);
  const rep = P.monthlyReport(db, '2026-09');
  assert.deepStrictEqual(rep.rows.map((r) => r.emp.name), ['Юлія', 'Юліанна', 'Яна', 'Софія']);
  assert.deepStrictEqual([rep.total.minutes, rep.total.accrued], [1005, 1675]);
  const ds = P.dayStats(db, '2026-09-02');
  assert.deepStrictEqual([ds.rows.length, ds.minutes, ds.accrued], [1, 315, 525]);
  assert.strictEqual(P.dayAccrued(db, '2026-09-10'), 0);
  const s = P.summary(db, yu, '2026-09');
  assert.deepStrictEqual([s.hours, s.accrued, s.balance], ['11 год 45 хв', 1175, 1175]);
});

test('ledger: advances, payouts, fines, bonuses, balance, owner refused, idempotent', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const ow = byName(db, 'Власник');
  S.start(db, yu, at('2026-09-01', '09:00')); S.end(db, yu, at('2026-09-01', '19:00')); // 1000 грн
  const D = '2026-09-02';
  const a = P.addLedger(db, { emp_id: yu.id, type: 'advance', amount: 300, comment: 'на тиждень', admin_id: ow.id, idem_key: 'k1', ref_date: D });
  assert.deepStrictEqual([a.ok, a.dup], [true, false]);
  assert.strictEqual(P.addLedger(db, { emp_id: yu.id, type: 'advance', amount: 300, admin_id: ow.id, idem_key: 'k1', ref_date: D }).dup, true);
  P.addLedger(db, { emp_id: yu.id, type: 'payout', amount: 500, admin_id: ow.id, idem_key: 'k2', ref_date: D });
  let s = P.summary(db, yu, '2026-09');
  assert.deepStrictEqual([s.accrued, s.advances, s.payouts, s.balance], [1000, 300, 500, 200]);
  // штраф зменшує, бонус збільшує
  const f = P.addLedger(db, { emp_id: yu.id, type: 'fine', amount: 150, comment: 'запізнення', admin_id: ow.id, idem_key: 'k3', ref_date: D });
  P.addLedger(db, { emp_id: yu.id, type: 'bonus', amount: 400, admin_id: ow.id, idem_key: 'k4', ref_date: D });
  s = P.summary(db, yu, '2026-09');
  assert.deepStrictEqual([s.accrued, s.bonuses, s.fines, s.earned, s.advances, s.payouts, s.balance], [1000, 400, 150, 1250, 300, 500, 450]);
  // операція іншого місяця не потрапляє у вересень, але входить у загальний залишок
  P.addLedger(db, { emp_id: yu.id, type: 'fine', amount: 50, idem_key: 'k5', ref_date: '2026-10-03' });
  s = P.summary(db, yu, '2026-09', '2026-10');
  assert.deepStrictEqual([s.fines, s.balance], [150, 400]);
  assert.deepStrictEqual(P.period(db, yu, '2026-10-01', '2026-10-31').fines, 50);
  // історія та фільтри
  assert.deepStrictEqual(P.ops(db, { empId: yu.id, type: 'fine' }).map((l) => l.amount), [50, 150]);
  assert.strictEqual(P.ops(db, { empId: yu.id }).length, 5);
  assert.match(P.ledgerLine(P.getLedger(db, f.id), { withName: true }), /⛔ 02\.09\.2026 · Юлія · штраф 150 грн · запізнення/);
  // виправлення і видалення керівником: старе значення в аудиті, видалене не рахується
  const e = P.editLedger(db, f.id, { amount: 100, comment: 'запізнення 10 хв' }, ow.id);
  assert.deepStrictEqual([e.ok, e.before.amount, e.op.amount, e.op.comment, e.op.edited_by], [true, 150, 100, 'запізнення 10 хв', ow.id]);
  assert.strictEqual(P.summary(db, yu, '2026-09', '2026-10').balance, 450);
  assert.strictEqual(P.editLedger(db, f.id, { amount: -5 }, ow.id).ok, false);
  assert.strictEqual(P.removeLedger(db, f.id, ow.id).ok, true);
  assert.strictEqual(P.summary(db, yu, '2026-09', '2026-10').balance, 550);
  assert.strictEqual(P.ops(db, { empId: yu.id, type: 'fine' }).length, 1);
  assert.strictEqual(P.removeLedger(db, f.id, ow.id).ok, false);
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM audit WHERE action IN ('ledger.edit','ledger.delete')").get().c, 2);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM ledger').get().c, 5); // запис лишився в базі
  assert.strictEqual(P.addLedger(db, { emp_id: ow.id, type: 'fine', amount: 100 }).ok, false);
  assert.strictEqual(P.addLedger(db, { emp_id: yu.id, type: 'advance', amount: 10.5 }).ok, false);
  // звіт за період: витрати на персонал = за години + бонуси − штрафи
  const rep = P.periodReport(db, '2026-09-01', '2026-09-30');
  assert.deepStrictEqual([rep.total.accrued, rep.total.bonuses, rep.total.fines, rep.total.cost], [1000, 400, 0, 1400]);
});

test('revenue: daily entry, bonus rules, auto bonuses, recalculation, manual override kept', () => {
  const V = require('../src/revenue');
  const db = fresh(); const yu = byName(db, 'Юлія'); const yl = byName(db, 'Юліанна'); const ya = byName(db, 'Яна'); const ow = byName(db, 'Власник');
  const D = '2026-12-14';
  S.start(db, yu, at(D, '08:00')); S.end(db, yu, at(D, '15:00'));
  S.start(db, yl, at(D, '15:00')); S.end(db, yl, at(D, '22:00'));
  S.start(db, ow, at(D, '10:00')); S.end(db, ow, at(D, '12:00')); // власник не отримує бонусів
  // без умов бонусів немає
  let r = V.set(db, D, 12000, { by: yu.id, author: 'Юлія' });
  assert.deepStrictEqual([r.ok, r.prev, r.bonus.given.length], [true, null, 0]);
  assert.strictEqual(V.set(db, D, -1).ok, false);
  assert.strictEqual(V.set(db, D, 10.5).ok, false);
  // умови: від 10 000 → 200 грн кожному, від 20 000 → 2 % виручки
  V.setRules(db, { split: 'each', tiers: [{ from: 20000, unit: 'pct', value: 2 }, { from: 10000, unit: 'uah', value: 200 }] }, ow.id);
  assert.deepStrictEqual(V.rules(db).tiers.map((t) => t.from), [10000, 20000]);
  assert.match(V.rulesText(V.rules(db)), /1\. від 10 000 грн → 200 грн\n2\. від 20 000 грн → 2 % виручки\nРозподіл: кожному/);
  assert.deepStrictEqual([V.calcBonus(V.rules(db), 9999, 2).perPerson, V.calcBonus(V.rules(db), 10000, 2).perPerson, V.calcBonus(V.rules(db), 25000, 2).perPerson], [0, 200, 500]);
  assert.strictEqual(V.calcBonus({ split: 'shared', tiers: [{ from: 0, unit: 'pct', value: 3 }] }, 20000, 3).perPerson, 200);
  r = V.set(db, D, 12000, { by: ow.id, author: 'Власник' });
  assert.deepStrictEqual(r.bonus.given.map((g) => [g.emp.name, g.amount]), [['Юлія', 200], ['Юліанна', 200]]);
  assert.deepStrictEqual([P.summary(db, yu, '2026-12').bonuses, P.summary(db, ya, '2026-12').bonuses], [200, 0]);
  // повторне внесення не дублює
  V.set(db, D, 12000, { by: ow.id });
  assert.strictEqual(P.ops(db, { type: 'bonus' }).length, 2);
  // змінили виручку → бонуси перераховано (2 % від 25 000 = 500)
  r = V.set(db, D, 25000, { by: ow.id });
  assert.deepStrictEqual([r.prev, P.summary(db, yu, '2026-12').bonuses, P.ops(db, { type: 'bonus' }).length], [12000, 500, 2]);
  // хтось прийшов пізніше → перерахунок додає і йому
  S.start(db, ya, at(D, '18:00')); S.end(db, ya, at(D, '22:00'));
  V.recalc(db, D);
  assert.strictEqual(P.summary(db, ya, '2026-12').bonuses, 500);
  // керівник виправив бонус Юлії вручну → перерахунок його не чіпає
  const op = P.ops(db, { empId: yu.id, type: 'bonus' })[0];
  P.editLedger(db, op.id, { amount: 700 }, ow.id);
  V.set(db, D, 30000, { by: ow.id });
  assert.deepStrictEqual([P.summary(db, yu, '2026-12').bonuses, P.summary(db, yl, '2026-12').bonuses], [700, 600]);
  // видалений авто-бонус не повертається
  P.removeLedger(db, P.ops(db, { empId: yl.id, type: 'bonus' })[0].id, ow.id);
  V.recalc(db, D);
  assert.strictEqual(P.summary(db, yl, '2026-12').bonuses, 0);
  // історія та суми
  V.set(db, '2026-12-15', 8000, { by: ow.id }); V.set(db, '2026-12-21', 5000, { by: ow.id });
  assert.deepStrictEqual([V.sum(db, '2026-12-14', '2026-12-20'), V.sum(db, '2026-12-01', '2026-12-31'), V.between(db, '2026-12-01', '2026-12-31').length], [38000, 43000, 3]);
  assert.strictEqual(V.bonusOn(db, D), 700 + 600);
  // виручку нижче порога → авто-бонуси знято (крім виправленого вручну)
  V.set(db, D, 5000, { by: ow.id });
  assert.deepStrictEqual([P.summary(db, ya, '2026-12').bonuses, P.summary(db, yu, '2026-12').bonuses], [0, 700]);
});

test('employees: link by id, link by code, uniqueness', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const ir = byName(db, 'Юліанна');
  assert.strictEqual(E.link(db, yu.id, 111, null).ok, true);
  assert.strictEqual(E.link(db, ir.id, 111, null).ok, false);
  const code = E.makeLinkCode(db, ir.id);
  assert.strictEqual(E.redeemCode(db, '000000', 222).ok, false);
  assert.strictEqual(E.redeemCode(db, code, 222).emp.name, 'Юліанна');
  assert.strictEqual(E.redeemCode(db, code, 333).ok, false);
});

test('shift edit and delete by admin', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const adm = byName(db, 'Власник');
  const { shift } = S.start(db, yu, at('2026-09-21', '08:00'));
  assert.strictEqual(S.edit(db, shift.id, { ended_at: T.kyivToIso('2026-09-21', '07:00') }, adm.id).ok, false);
  const ok = S.edit(db, shift.id, { ended_at: T.kyivToIso('2026-09-21', '16:00'), note: 'забула' }, adm.id);
  assert.match(S.line(ok.shift), /08:00–16:00 \(8 год 00 хв\) · виправлено/);
  assert.strictEqual(S.create(db, yu.id, T.kyivToIso('2026-09-20', '09:00'), T.kyivToIso('2026-09-20', '15:00'), adm.id).shift.date, '2026-09-20');
  assert.strictEqual(S.remove(db, shift.id, adm.id).ok, true);
  assert.strictEqual(S.byId(db, shift.id), null);
});

test('reports: categories, problems open/done, filters', () => {
  const db = fresh();
  R.add(db, { date: '2026-09-21', kind: 'photo', category: 'cash', file_id: 'F1', author: 'Юлія', comment: 'вечір' });
  R.add(db, { date: '2026-09-21', kind: 'video', category: 'problem', file_id: 'V1', author: 'Юліанна', comment: 'тече кран' });
  R.add(db, { date: '2026-09-20', kind: 'photo', category: 'photo', file_id: 'F2', author: 'Юлія' });
  assert.strictEqual(R.onDate(db, '2026-09-21').length, 2);
  assert.strictEqual(R.onDate(db, '2026-09-21', 'cash').length, 1);
  assert.strictEqual(R.recent(db, 5, 'problem')[0].file_id, 'V1');
  assert.strictEqual(R.openProblems(db).length, 1);
  R.setStatus(db, 2, 'done');
  assert.strictEqual(R.openProblems(db).length, 0);
  assert.match(R.line(R.byId(db, 2)), /🚨 Проблема.*🎥 відео.*Юліанна · ✅ вирішено/);
  assert.match(R.line(R.byId(db, 1)), /💵 Звіт каси.*📷 фото.*Юлія/);
});

test('help: sections, articles, media, edit, delete', () => {
  const db = fresh();
  const a = H.add(db, { section: 'Instasport', title: 'Як провести абонемент', body: 'Крок 1…', media: [{ kind: 'photo', file_id: 'P1' }] }, 4);
  H.add(db, { section: 'Level Nine', title: 'Відкриття зали', body: '' }, 4);
  assert.deepStrictEqual(H.sections(db).map((s) => [s.section, s.n]), [['Instasport', 1], ['Level Nine', 1]]);
  assert.strictEqual(H.list(db, 'Instasport')[0].title, 'Як провести абонемент');
  H.addMedia(db, a.id, { kind: 'video', file_id: 'V1' }, 4);
  assert.deepStrictEqual(H.media(H.byId(db, a.id)).map((m) => m.file_id), ['P1', 'V1']);
  H.setBody(db, a.id, 'Крок 1, крок 2', 4);
  assert.strictEqual(H.byId(db, a.id).body, 'Крок 1, крок 2');
  assert.strictEqual(H.search(db, 'абонемент').length, 1);
  H.remove(db, a.id, 4);
  assert.strictEqual(H.byId(db, a.id), null);
});

test('employees: rename keeps history, duplicate names refused; delete only without history; roles', () => {
  const db = fresh(); const yu = byName(db, 'Юлія'); const so = byName(db, 'Софія'); const ow = byName(db, 'Власник');
  S.start(db, yu, at('2026-12-01', '09:00')); S.end(db, yu, at('2026-12-01', '15:00'));
  const r = E.rename(db, yu.id, '  Юлія   К. ', ow.id);
  assert.deepStrictEqual([r.ok, r.before, r.emp.name], [true, 'Юлія', 'Юлія К.']);
  assert.strictEqual(P.accruedMonth(db, E.byId(db, yu.id), '2026-12'), 600); // зміни лишились за нею
  assert.strictEqual(E.rename(db, yu.id, 'Яна', ow.id).ok, false);
  assert.strictEqual(E.rename(db, yu.id, 'Я', ow.id).ok, false);
  assert.deepStrictEqual([E.hasHistory(db, yu.id), E.hasHistory(db, so.id)], [true, false]);
  assert.match(E.remove(db, yu.id, ow.id).reason, /лише прибрати зі списку/);
  assert.strictEqual(E.remove(db, ow.id, ow.id).ok, false);
  assert.strictEqual(E.remove(db, so.id, ow.id).ok, true);
  assert.strictEqual(E.byId(db, so.id), null);
  E.setRole(db, yu.id, 'coowner', ow.id);
  assert.deepStrictEqual([E.isOwner(E.byId(db, yu.id)), E.owner(db).id], [true, ow.id]);
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM audit WHERE action IN ('employee.rename','employee.delete')").get().c, 2);
});

test("owner's bonus table is the default; migration v4 installs it and gives the long-serving employee the name Юліанна", () => {
  const config = require('../src/config'); const V = require('../src/revenue');
  config.defaultBonusTiers = [[0, 100], [15000, 200], [20000, 300], [25000, 400], [30000, 500], [35000, 600], [40000, 700], [45000, 800], [50000, 1000], [55000, 1200], [60000, 1500]];
  try {
    // нова база одразу має таблицю
    let db = fresh();
    const r = V.rules(db);
    assert.deepStrictEqual([r.split, r.tiers.length], ['each', 11]);
    const bonus = (amount) => V.calcBonus(r, amount, 1).perPerson;
    assert.deepStrictEqual([0, 9000, 14999, 15000, 19999, 20000, 27500, 30000, 39999, 40000, 49999, 50000, 54999, 55000, 59999, 60000, 95000].map(bonus),
      [100, 100, 100, 200, 200, 300, 400, 500, 600, 700, 800, 1000, 1000, 1200, 1200, 1500, 1500]);
    assert.strictEqual(V.calcBonus(r, 32000, 2).perPerson, 500); // кожному, хто працював
    db.close();
    // стара база v3: «Юлія» з історією + порожня «Юліанна» → імена міняються місцями, історія лишається за людиною
    const file = tmpFile('v3.sqlite');
    db = open(file);
    const yu = byName(db, 'Юлія');
    E.link(db, yu.id, 2001, null);
    S.start(db, yu, at('2026-12-01', '09:00')); S.end(db, yu, at('2026-12-01', '17:00'));
    db.prepare("DELETE FROM settings WHERE key = 'bonus_rules'").run();
    db.setting('schema_v', '3'); db.close();
    db = open(file);
    const long = E.byTelegram(db, 2001);
    assert.deepStrictEqual([long.id, long.name, P.accruedMonth(db, long, '2026-12')], [yu.id, 'Юліанна', 800]);
    assert.deepStrictEqual(E.list(db).filter((e) => e.pay_type !== 'none').map((e) => e.name), ['Юліанна', 'Юлія', 'Яна', 'Софія']);
    assert.strictEqual(V.rules(db).tiers.length, 11);
    assert.strictEqual(db.setting('schema_v'), '5');
    // власник змінив умови → наступний запуск їх не перезаписує; імена вдруге не міняються
    V.setRules(db, { split: 'shared', tiers: [{ from: 0, unit: 'pct', value: 1 }] }, null); db.close();
    db = open(file);
    assert.deepStrictEqual([V.rules(db).split, V.rules(db).tiers.length, E.byTelegram(db, 2001).name], ['shared', 1, 'Юліанна']);
    db.close();
    // якщо «Юліанна» вже прив'язана або має зміни — нічого не чіпаємо
    const file2 = tmpFile('v3b.sqlite');
    db = open(file2);
    S.start(db, byName(db, 'Юлія'), at('2026-12-01', '09:00')); S.end(db, byName(db, 'Юлія'), at('2026-12-01', '17:00'));
    E.link(db, byName(db, 'Юліанна').id, 3003, null);
    db.setting('schema_v', '3'); db.close();
    db = open(file2);
    assert.strictEqual(E.byTelegram(db, 3003).name, 'Юліанна');
    db.close();
  } finally { config.defaultBonusTiers = []; }
});

test('reception account: migration v5 takes admin rights from the shared gym account once; later the owner decides', () => {
  const config = require('../src/config');
  const file = tmpFile('desk.sqlite');
  config.extraAdmins = [{ telegram_id: 5550001, name: 'Рецепція' }, { telegram_id: 5550002, name: 'Олена' }];
  try {
    // стара база v4: обидва акаунти з EXTRA_ADMINS — адміністратори
    let db = open(file);
    db.prepare("UPDATE employees SET role = 'admin' WHERE telegram_id IN (5550001, 5550002)").run();
    const yu = byName(db, 'Юлія');
    S.start(db, yu, at('2026-12-01', '09:00')); S.end(db, yu, at('2026-12-01', '17:00'));
    db.setting('schema_v', '4'); db.close();
    db = open(file);
    const desk = E.byTelegram(db, 5550001); const olena = E.byTelegram(db, 5550002);
    assert.deepStrictEqual([desk.role, E.isAdmin(desk), E.isDesk(desk), E.roleText(desk)], ['desk', false, true, 'рецепція (спільний акаунт, лише звіти)']);
    assert.deepStrictEqual([olena.role, E.isAdmin(olena)], ['admin', true]); // іншого адміністратора не чіпаємо
    assert.strictEqual(db.setting('schema_v'), '5');
    assert.strictEqual(P.accruedMonth(db, byName(db, 'Юлія'), '2026-12'), 800); // дані на місці
    assert.ok(!E.admins(db).some((a) => a.telegram_id === 5550001));
    // власник повернув права рецепції та зняв їх з Олени → перезапуск нічого не повертає
    E.setRole(db, desk.id, 'admin', null); E.setRole(db, olena.id, 'employee', null); db.close();
    db = open(file);
    assert.deepStrictEqual([E.byTelegram(db, 5550001).role, E.byTelegram(db, 5550002).role], ['admin', 'employee']);
    db.close();
    // нова база: акаунт рецепції одразу без прав адміністратора
    db = open(tmpFile('desk2.sqlite'));
    assert.deepStrictEqual([E.byTelegram(db, 5550001).role, E.byTelegram(db, 5550002).role], ['desk', 'admin']);
    db.close();
  } finally { config.extraAdmins = []; }
});
