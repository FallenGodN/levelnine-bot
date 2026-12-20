'use strict';
// Денна виручка та автоматичні бонуси від неї.
//
// Умови бонусів задає власник у боті (⚙️ Умови бонусів) і вони лежать у settings.bonus_rules:
//   { split: 'each' | 'shared', tiers: [{ from: 10000, unit: 'uah' | 'pct', value: 200 }, …] }
// Працює найвищий поріг, якого досягла виручка дня. unit 'uah' — сума в гривнях, 'pct' — відсоток від виручки.
// split 'each' — цю суму отримує КОЖЕН, хто мав зміну цього дня; 'shared' — сума ділиться порівну між ними.
// Без умов бонуси не нараховуються.
const T = require('./time');
const P = require('./payroll');

const DEFAULT_RULES = { split: 'each', tiers: [] };

function rules(db) {
  try {
    const r = JSON.parse(db.setting('bonus_rules') || 'null');
    if (!r || !Array.isArray(r.tiers)) return { ...DEFAULT_RULES, tiers: [] };
    return { split: r.split === 'shared' ? 'shared' : 'each', tiers: r.tiers.filter((t) => t && t.from >= 0 && t.value > 0).sort((a, b) => a.from - b.from) };
  } catch (_) { return { ...DEFAULT_RULES, tiers: [] }; }
}
function setRules(db, r, actorId) {
  const clean = { split: r.split === 'shared' ? 'shared' : 'each', tiers: (r.tiers || []).map((t) => ({ from: Math.round(Number(t.from)), unit: t.unit === 'pct' ? 'pct' : 'uah', value: Number(t.value) })).filter((t) => t.from >= 0 && t.value > 0).sort((a, b) => a.from - b.from) };
  db.setting('bonus_rules', JSON.stringify(clean));
  db.audit(actorId, 'bonus.rules', clean);
  return clean;
}
function tierText(t) { return `від ${T.money(t.from)} → ${t.unit === 'pct' ? `${String(t.value).replace('.', ',')} % виручки` : T.money(t.value)}`; }
function rulesText(r) {
  if (!r.tiers.length) return 'Умов ще немає — бонуси не нараховуються.';
  return `${r.tiers.map((t, i) => `${i + 1}. ${tierText(t)}`).join('\n')}\nРозподіл: ${r.split === 'shared' ? 'сума ділиться порівну між тими, хто працював' : 'кожному, хто працював цього дня'}`;
}

/** Бонус одному працівнику за день: { perPerson, tier } */
function calcBonus(r, amount, workers) {
  const tier = [...r.tiers].reverse().find((t) => amount >= t.from) || null;
  if (!tier || workers <= 0) return { perPerson: 0, tier };
  const pool = tier.unit === 'pct' ? (amount * tier.value) / 100 : tier.value;
  return { perPerson: Math.round(r.split === 'shared' ? pool / workers : pool), tier };
}

function get(db, date) { return db.prepare('SELECT * FROM revenue WHERE date = ?').get(date) || null; }
function between(db, from, to) { return db.prepare('SELECT * FROM revenue WHERE date >= ? AND date <= ? ORDER BY date').all(from, to); }
function sum(db, from, to) { return db.prepare('SELECT COALESCE(SUM(amount),0) s FROM revenue WHERE date >= ? AND date <= ?').get(from, to).s; }

/** Хто мав зміну цього дня (і в кого ведеться зарплата). */
function workersOn(db, date) {
  return db.prepare("SELECT DISTINCT e.* FROM employees e JOIN shifts s ON s.emp_id = e.id WHERE s.date = ? AND e.pay_type <> 'none' ORDER BY e.id").all(date);
}

/**
 * Перерахувати автоматичні бонуси за день. Ідемпотентно: старі авто-бонуси цього дня замінюються.
 * Бонус, який керівник виправив або видалив вручну, не чіпається.
 */
function recalc(db, date) {
  const rev = get(db, date);
  const kept = new Set(db.prepare("SELECT emp_id FROM ledger WHERE type = 'bonus' AND auto = 1 AND ref_date = ? AND (edited_at IS NOT NULL OR deleted_at IS NOT NULL)").all(date).map((x) => x.emp_id));
  db.prepare("DELETE FROM ledger WHERE type = 'bonus' AND auto = 1 AND ref_date = ? AND edited_at IS NULL AND deleted_at IS NULL").run(date);
  if (!rev) return { date, amount: null, perPerson: 0, tier: null, given: [] };
  const workers = workersOn(db, date);
  const r = rules(db);
  const { perPerson, tier } = calcBonus(r, rev.amount, workers.length);
  const given = [];
  if (perPerson > 0) {
    for (const e of workers) {
      if (kept.has(e.id)) continue;
      const res = P.addLedger(db, { emp_id: e.id, type: 'bonus', amount: perPerson, comment: `виручка ${T.money(rev.amount)}`, idem_key: `bonus:${date}:${e.id}`, ref_date: date, auto: 1 });
      if (res.ok && !res.dup) given.push({ emp: e, amount: perPerson });
    }
  }
  return { date, amount: rev.amount, perPerson, tier, given, workers };
}

/** Внести / змінити виручку за день. Повертає попереднє значення та нараховані бонуси. */
function set(db, date, amount, { by = null, author = null, comment = null } = {}) {
  if (!Number.isInteger(amount) || amount < 0) return { ok: false, reason: 'Виручка має бути цілим числом, не меншим за 0' };
  const prev = get(db, date);
  if (prev) db.prepare("UPDATE revenue SET amount = ?, comment = COALESCE(?, comment), entered_by = ?, author = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE date = ?").run(amount, comment, by, author, date);
  else db.prepare('INSERT INTO revenue (date, amount, comment, entered_by, author) VALUES (?, ?, ?, ?, ?)').run(date, amount, comment, by, author);
  db.audit(by, 'revenue.set', { date, from: prev ? prev.amount : null, to: amount });
  return { ok: true, prev: prev ? prev.amount : null, bonus: recalc(db, date) };
}
function remove(db, date, by) {
  const prev = get(db, date); if (!prev) return { ok: false, reason: 'Виручку за цей день не внесено' };
  db.prepare('DELETE FROM revenue WHERE date = ?').run(date);
  db.audit(by, 'revenue.delete', { date, amount: prev.amount });
  recalc(db, date);
  return { ok: true, prev: prev.amount };
}

/** Сума авто- та ручних бонусів за день (для списків). */
function bonusOn(db, date) { return db.prepare("SELECT COALESCE(SUM(amount),0) s FROM ledger WHERE type = 'bonus' AND ref_date = ? AND deleted_at IS NULL").get(date).s; }

module.exports = { rules, setRules, rulesText, tierText, calcBonus, get, between, sum, workersOn, recalc, set, remove, bonusOn };
