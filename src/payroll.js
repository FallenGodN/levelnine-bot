'use strict';
const T = require('./time');

/**
 * Правила:
 *  - hourly: ставка за годину, рахується до хвилини за фактичною тривалістю змін
 *    (відкрита зміна рахується до поточного моменту);
 *  - daily / monthly: залишено для сумісності;
 *  - none (власник / адміністратор): 0 і не входить у підсумки.
 * Операції (ledger): bonus збільшує зарплату, fine зменшує; advance і payout — уже видані гроші.
 *   до виплати = нараховано за години + бонуси − штрафи − аванси − виплати
 * Кожна операція має ref_date (київська дата, до якої вона належить); видалені (deleted_at) у суми не входять.
 */
const round2 = (n) => Math.round(n * 100) / 100;
const TYPES = {
  advance: { label: 'аванс', icon: '➕', acc: 'Аванс' },
  payout: { label: 'виплата', icon: '💸', acc: 'Виплату' },
  fine: { label: 'штраф', icon: '⛔', acc: 'Штраф' },
  bonus: { label: 'бонус', icon: '🎁', acc: 'Бонус' },
};

function shiftMinutes(s, now = new Date()) {
  const end = s.ended_at ? new Date(s.ended_at) : now;
  return Math.max(0, Math.round((end - new Date(s.started_at)) / 60000));
}
function minutesRange(db, empId, from, to, now = new Date()) {
  return db.prepare('SELECT * FROM shifts WHERE emp_id = ? AND date >= ? AND date <= ?').all(empId, from, to).reduce((a, s) => a + shiftMinutes(s, now), 0);
}
function minutesMonth(db, empId, month, now = new Date()) { return minutesRange(db, empId, ...T.monthRange(month), now); }
function minutesAll(db, empId, now = new Date()) {
  return db.prepare('SELECT * FROM shifts WHERE emp_id = ?').all(empId).reduce((a, s) => a + shiftMinutes(s, now), 0);
}
function minutesOn(db, empId, date, now = new Date()) { return minutesRange(db, empId, date, date, now); }
function payFor(emp, minutes) { return emp.pay_type === 'hourly' ? round2((minutes / 60) * emp.rate) : 0; }

function paidDaysRange(db, empId, from, to) {
  return db.prepare('SELECT COUNT(DISTINCT date) c FROM shifts WHERE emp_id = ? AND date >= ? AND date <= ?').get(empId, from, to).c;
}
function paidDays(db, empId, month) { return paidDaysRange(db, empId, ...T.monthRange(month)); }
function paidDaysAll(db, empId) {
  return db.prepare('SELECT COUNT(DISTINCT date) c FROM shifts WHERE emp_id = ?').get(empId).c;
}
function hireMonth(db, emp) {
  const first = db.prepare('SELECT MIN(date) d FROM shifts WHERE emp_id = ?').get(emp.id).d;
  const created = T.parts(new Date(emp.created_at)).month;
  return first && first.slice(0, 7) < created ? first.slice(0, 7) : created;
}
function monthsBetween(a, b) {
  const [ay, am] = a.split('-').map(Number); const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am) + 1;
}

/** Нараховано за години в діапазоні дат. */
function accruedRange(db, emp, from, to, now = new Date()) {
  if (emp.pay_type === 'hourly') return payFor(emp, minutesRange(db, emp.id, from, to, now));
  if (emp.pay_type === 'daily') return paidDaysRange(db, emp.id, from, to) * emp.rate;
  if (emp.pay_type === 'monthly') return from.endsWith('-01') && from.slice(0, 7) === to.slice(0, 7) && to.slice(8) >= '28' && from.slice(0, 7) >= hireMonth(db, emp) ? emp.rate : 0;
  return 0;
}
function accruedMonth(db, emp, month, now = new Date()) { return accruedRange(db, emp, ...T.monthRange(month), now); }
function accruedAll(db, emp, nowMonth, now = new Date()) {
  if (emp.pay_type === 'hourly') return payFor(emp, minutesAll(db, emp.id, now));
  if (emp.pay_type === 'daily') return paidDaysAll(db, emp.id) * emp.rate;
  if (emp.pay_type === 'monthly') return Math.max(0, monthsBetween(hireMonth(db, emp), nowMonth)) * emp.rate;
  return 0;
}
function ledgerSum(db, empId, type, from = null, to = null) {
  return from
    ? db.prepare('SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE emp_id = ? AND type = ? AND deleted_at IS NULL AND ref_date >= ? AND ref_date <= ?').get(empId, type, from, to).s
    : db.prepare('SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE emp_id = ? AND type = ? AND deleted_at IS NULL').get(empId, type).s;
}

/** Усе за діапазон дат по одному працівнику. */
function period(db, emp, from, to, now = new Date()) {
  const minutes = minutesRange(db, emp.id, from, to, now);
  const accrued = accruedRange(db, emp, from, to, now);
  const bonuses = ledgerSum(db, emp.id, 'bonus', from, to);
  const fines = ledgerSum(db, emp.id, 'fine', from, to);
  const advances = ledgerSum(db, emp.id, 'advance', from, to);
  const payouts = ledgerSum(db, emp.id, 'payout', from, to);
  return { from, to, minutes, hours: T.hoursText(minutes), accrued, bonuses, fines, advances, payouts, earned: round2(accrued + bonuses - fines) };
}
/** Залишок до виплати за весь час. */
function balanceOf(db, emp, now = new Date()) {
  const nowMonth = T.parts(now).month;
  const totalAccrued = accruedAll(db, emp, nowMonth, now);
  const totalBonuses = ledgerSum(db, emp.id, 'bonus');
  const totalFines = ledgerSum(db, emp.id, 'fine');
  const totalPaid = ledgerSum(db, emp.id, 'advance') + ledgerSum(db, emp.id, 'payout');
  return { totalAccrued, totalBonuses, totalFines, totalPaid, totalEarned: round2(totalAccrued + totalBonuses - totalFines), balance: round2(totalAccrued + totalBonuses - totalFines - totalPaid) };
}

/** Зведення по працівнику: місяць + загальний залишок. */
function summary(db, emp, month, nowMonth = month, now = new Date()) {
  const p = period(db, emp, ...T.monthRange(month), now);
  const b = balanceOf(db, emp, now);
  return {
    month,
    days: emp.pay_type === 'daily' ? paidDays(db, emp.id, month) : null,
    minutes: emp.pay_type === 'hourly' ? p.minutes : null, hours: emp.pay_type === 'hourly' ? p.hours : null,
    accrued: p.accrued, bonuses: p.bonuses, fines: p.fines, earned: p.earned, advances: p.advances, payouts: p.payouts, paid: p.advances + p.payouts,
    ...b,
  };
}

/** Аванс / виплата / штраф / бонус. idem_key захищає від подвійного натискання. */
function addLedger(db, { emp_id, type, amount, comment, admin_id, idem_key, ref_date, auto = 0 }) {
  if (!TYPES[type]) throw new Error('bad type');
  if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: 'Сума має бути цілим додатним числом' };
  const emp = db.prepare('SELECT * FROM employees WHERE id = ?').get(emp_id);
  if (!emp) return { ok: false, reason: 'Працівника не знайдено' };
  if (emp.pay_type === 'none') return { ok: false, reason: 'У цієї людини зарплата не ведеться — операції неможливі' };
  try {
    const r = db.prepare('INSERT INTO ledger (emp_id, type, amount, comment, admin_id, idem_key, ref_date, auto) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(emp_id, type, amount, comment || null, admin_id || null, idem_key || null, ref_date || T.parts().date, auto ? 1 : 0);
    if (!auto) db.audit(admin_id, `ledger.${type}`, { id: r.lastInsertRowid, emp_id, amount, comment });
    return { ok: true, id: r.lastInsertRowid, dup: false };
  } catch (e) {
    if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return { ok: true, dup: true };
    throw e;
  }
}
const OP_SELECT = 'SELECT l.*, e.name emp_name, a.name admin_name FROM ledger l JOIN employees e ON e.id = l.emp_id LEFT JOIN employees a ON a.id = l.admin_id';
function getLedger(db, id) { return db.prepare(`${OP_SELECT} WHERE l.id = ?`).get(id) || null; }
/** Виправлення суми / коментаря / дати керівником. Старе значення лишається в журналі аудиту. */
function editLedger(db, id, { amount, comment, ref_date }, actorId) {
  const l = getLedger(db, id);
  if (!l || l.deleted_at) return { ok: false, reason: 'Запис не знайдено' };
  if (amount !== undefined && (!Number.isInteger(amount) || amount <= 0)) return { ok: false, reason: 'Сума має бути цілим додатним числом' };
  const next = { amount: amount === undefined ? l.amount : amount, comment: comment === undefined ? l.comment : (comment || null), ref_date: ref_date || l.ref_date };
  db.prepare("UPDATE ledger SET amount = ?, comment = ?, ref_date = ?, edited_by = ?, edited_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(next.amount, next.comment, next.ref_date, actorId || null, id);
  db.audit(actorId, 'ledger.edit', { id, from: { amount: l.amount, comment: l.comment, ref_date: l.ref_date }, to: next });
  return { ok: true, before: l, op: getLedger(db, id) };
}
function removeLedger(db, id, actorId) {
  const l = getLedger(db, id);
  if (!l || l.deleted_at) return { ok: false, reason: 'Запис не знайдено' };
  db.prepare("UPDATE ledger SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), deleted_by = ? WHERE id = ?").run(actorId || null, id);
  db.audit(actorId, 'ledger.delete', { id, emp_id: l.emp_id, type: l.type, amount: l.amount, comment: l.comment, ref_date: l.ref_date });
  return { ok: true, op: l };
}
/** Історія операцій: фільтри за працівником, типом, датами. */
function ops(db, { empId = null, type = null, from = null, to = null, limit = 30 } = {}) {
  const w = ['l.deleted_at IS NULL']; const a = [];
  if (empId) { w.push('l.emp_id = ?'); a.push(empId); }
  if (type) { w.push('l.type = ?'); a.push(type); }
  if (from) { w.push('l.ref_date >= ?'); a.push(from); }
  if (to) { w.push('l.ref_date <= ?'); a.push(to); }
  return db.prepare(`${OP_SELECT} WHERE ${w.join(' AND ')} ORDER BY l.ref_date DESC, l.id DESC LIMIT ?`).all(...a, limit);
}
function history(db, empId, n = 30) { return ops(db, { empId, limit: n }); }
function ledgerLine(l, { withName = false } = {}) {
  const t = TYPES[l.type] || { label: l.type, icon: '•' };
  const who = withName && l.emp_name ? ` · ${l.emp_name}` : '';
  const tags = [l.auto ? 'авто' : null, l.edited_at ? 'виправлено' : null].filter(Boolean).join(', ');
  return `${t.icon} ${T.uaDate(l.ref_date || T.parts(new Date(l.created_at)).date)}${who} · ${t.label} ${T.money(l.amount)}${l.comment ? ' · ' + l.comment : ''}${tags ? ' · ' + tags : ''}`;
}

function paidEmployees(db) { return db.prepare("SELECT * FROM employees WHERE pay_type <> 'none' ORDER BY id").all(); }
/** Звіт за довільний діапазон: рядок на працівника + разом. Неактивні показуються, якщо в них щось було або є залишок. */
function periodReport(db, from, to, now = new Date()) {
  const rows = [];
  for (const e of paidEmployees(db)) {
    const p = period(db, e, from, to, now); const b = balanceOf(db, e, now);
    const any = p.minutes || p.bonuses || p.fines || p.advances || p.payouts;
    if (!e.active && !any && !b.balance) continue;
    rows.push({ emp: e, ...p, balance: b.balance });
  }
  const z = { minutes: 0, accrued: 0, bonuses: 0, fines: 0, advances: 0, payouts: 0, balance: 0 };
  const total = rows.reduce((a, r) => ({ minutes: a.minutes + r.minutes, accrued: round2(a.accrued + r.accrued), bonuses: a.bonuses + r.bonuses, fines: a.fines + r.fines, advances: a.advances + r.advances, payouts: a.payouts + r.payouts, balance: round2(a.balance + r.balance) }), z);
  total.cost = round2(total.accrued + total.bonuses - total.fines); // витрати на персонал
  return { from, to, rows, total };
}
/** Місячний звіт по всіх, у кого ведеться зарплата. */
function monthlyReport(db, month, nowMonth = month, now = new Date()) {
  const rep = periodReport(db, ...T.monthRange(month), now);
  for (const r of rep.rows) { r.days = r.emp.pay_type === 'daily' ? paidDays(db, r.emp.id, month) : null; if (r.emp.pay_type !== 'hourly') { r.hours = null; } }
  return { month, rows: rep.rows, total: rep.total };
}
/** За день: хвилини та нараховано по кожному, хто працював. */
function dayStats(db, date, now = new Date()) {
  const rows = paidEmployees(db).map((e) => { const minutes = minutesOn(db, e.id, date, now); return { emp: e, minutes, accrued: accruedRange(db, e, date, date, now) }; }).filter((r) => r.minutes > 0);
  return { rows, minutes: rows.reduce((a, r) => a + r.minutes, 0), accrued: round2(rows.reduce((a, r) => a + r.accrued, 0)) };
}
function dayAccrued(db, date, now = new Date()) { return dayStats(db, date, now).accrued; }

module.exports = { round2, TYPES, shiftMinutes, minutesRange, minutesMonth, minutesOn, payFor, paidDays, accruedRange, accruedMonth, accruedAll, ledgerSum, period, balanceOf, summary, addLedger, getLedger, editLedger, removeLedger, ops, history, ledgerLine, periodReport, monthlyReport, dayStats, dayAccrued, hireMonth };
