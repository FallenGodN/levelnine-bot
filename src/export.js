'use strict';
// Excel-експорт місяця: підсумок, зміни, усі операції (бонуси, штрафи, аванси, виплати), виручка, звіти.
const XLSX = require('xlsx');
const T = require('./time');
const E = require('./employees');
const P = require('./payroll');
const R = require('./reports');
const V = require('./revenue');

const hrs = (min) => Math.round((min / 60) * 100) / 100;

function monthWorkbook(db, month, nowMonth = month) {
  const [from, to] = T.monthRange(month);
  const rep = P.monthlyReport(db, month, nowMonth);
  const summary = [['Працівник', 'Оплата', 'Годин', 'Хвилин', 'За години', 'Бонуси', 'Штрафи', 'Нараховано', 'Аванси', 'Виплати', 'Залишок до виплати']];
  for (const r of rep.rows) summary.push([r.emp.name, E.payText(r.emp), hrs(r.minutes), r.minutes, r.accrued, r.bonuses, r.fines, r.earned, r.advances, r.payouts, r.balance]);
  summary.push(['Разом', '', hrs(rep.total.minutes), rep.total.minutes, rep.total.accrued, rep.total.bonuses, rep.total.fines, rep.total.cost, rep.total.advances, rep.total.payouts, rep.total.balance]);
  const revTotal = V.sum(db, from, to);
  summary.push([]);
  summary.push(['Виручка за місяць', '', '', '', revTotal]);
  summary.push(['Витрати на персонал', '', '', '', rep.total.cost, revTotal > 0 ? `${Math.round((rep.total.cost / revTotal) * 100)} % виручки` : '']);

  const shifts = [['Дата', 'Працівник', 'Початок', 'Кінець', 'Хвилин', 'Тривалість', 'Нараховано', 'Автозакрито', 'Поза графіком', 'Виправлено']];
  const rows = db.prepare('SELECT s.*, e.name, e.pay_type, e.rate FROM shifts s JOIN employees e ON e.id = s.emp_id WHERE s.date >= ? AND s.date <= ? ORDER BY s.started_at').all(from, to);
  for (const s of rows) { const min = P.shiftMinutes(s); shifts.push([T.uaDate(s.date), s.name, T.uaTime(s.started_at), s.ended_at ? T.uaTime(s.ended_at) : '(відкрита)', min, T.hoursText(min), s.pay_type === 'hourly' ? P.payFor(s, min) : '', s.auto_closed ? 'так' : '', s.start_outside || s.end_outside ? 'так' : '', s.edited_by ? 'так' : '']); }

  const ledger = [['Дата', 'Працівник', 'Тип', 'Сума', 'Коментар', 'Додав', 'Авто', 'Виправлено']];
  for (const l of P.ops(db, { from, to, limit: 5000 }).reverse()) ledger.push([T.uaDate(l.ref_date), l.emp_name, (P.TYPES[l.type] || {}).label || l.type, l.amount, l.comment || '', l.admin_name || '', l.auto ? 'так' : '', l.edited_at ? 'так' : '']);

  const revenue = [['Дата', 'День', 'Виручка', 'Бонуси', 'Вніс(ла)']];
  for (const r of V.between(db, from, to)) revenue.push([T.uaDate(r.date), T.WDS[T.weekdayOf(r.date)], r.amount, V.bonusOn(db, r.date), r.author || '']);
  revenue.push(['Разом', '', revTotal, P.ops(db, { type: 'bonus', from, to, limit: 5000 }).reduce((a, l) => a + l.amount, 0), '']);

  const reports = [['Дата і час', 'Автор', 'Категорія', 'Тип', 'Статус', 'Файл', 'Коментар']];
  for (const r of R.between(db, from, to).reverse()) reports.push([T.uaDateTime(r.created_at), r.author || '', (R.CAT[r.category] || r.category).replace(/^\S+ /, ''), r.kind, r.category === 'problem' ? (r.status === 'done' ? 'вирішено' : 'відкрито') : '', r.file_name || '', r.comment || '']);

  const wb = XLSX.utils.book_new();
  const add = (name, aoa, widths) => { const ws = XLSX.utils.aoa_to_sheet(aoa); ws['!cols'] = widths.map((w) => ({ wch: w })); XLSX.utils.book_append_sheet(wb, ws, name); };
  add('Підсумок', summary, [20, 14, 8, 8, 12, 10, 10, 12, 10, 10, 20]);
  add('Зміни', shifts, [12, 16, 9, 10, 8, 16, 12, 12, 14, 12]);
  add('Операції', ledger, [12, 16, 10, 10, 34, 14, 6, 10]);
  add('Виручка', revenue, [12, 6, 12, 10, 16]);
  add('Звіти', reports, [18, 14, 12, 10, 10, 24, 40]);
  return wb;
}

function monthXlsx(db, month, nowMonth) {
  const wb = monthWorkbook(db, month, nowMonth);
  return { name: `LEVEL_NINE_${month}.xlsx`, buffer: XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) };
}

module.exports = { monthWorkbook, monthXlsx };
