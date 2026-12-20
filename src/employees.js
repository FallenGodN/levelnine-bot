'use strict';
const crypto = require('crypto');

// Ролі: employee · desk (спільний акаунт рецепції: лише звіти й допомога) · admin · coowner (усі права власника, але сповіщення йдуть власнику) · owner
const isAdmin = (e) => !!e && (e.role === 'admin' || e.role === 'owner' || e.role === 'coowner');
/** Права власника: ставки, умови бонусів, виправлення записів, перейменування, ролі. */
const isOwner = (e) => !!e && (e.role === 'owner' || e.role === 'coowner');

/** Спільний акаунт на комп'ютері зали: за ним сидять самі працівники, тому жодних зарплат і чужих даних. */
const isDesk = (e) => !!e && e.role === 'desk';
const isDeskName = (name) => /рецепц|ресепш|recep/i.test(String(name || ''));

function list(db, { activeOnly = true } = {}) {
  return db.prepare(`SELECT * FROM employees ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY role = 'owner', id`).all();
}
function byId(db, id) { return db.prepare('SELECT * FROM employees WHERE id = ?').get(id) || null; }
function byTelegram(db, tgId) { return db.prepare('SELECT * FROM employees WHERE telegram_id = ? AND active = 1').get(tgId) || null; }
function owner(db) { return db.prepare("SELECT * FROM employees WHERE role = 'owner' LIMIT 1").get() || null; }
function admins(db) { return db.prepare("SELECT * FROM employees WHERE role IN ('admin','owner','coowner') AND active = 1 AND telegram_id IS NOT NULL").all(); }

/** Прив'язати Telegram ID напряму (адміністратор ввів число). */
function link(db, empId, tgId, actorId) {
  const taken = db.prepare('SELECT id, name FROM employees WHERE telegram_id = ? AND id <> ?').get(tgId, empId);
  if (taken) return { ok: false, reason: `Цей Telegram ID вже прив'язано до «${taken.name}»` };
  db.prepare('UPDATE employees SET telegram_id = ?, link_code = NULL WHERE id = ?').run(tgId, empId);
  db.audit(actorId, 'link', { empId, tgId });
  return { ok: true };
}
function unlink(db, empId, actorId) {
  db.prepare('UPDATE employees SET telegram_id = NULL WHERE id = ?').run(empId);
  db.audit(actorId, 'unlink', { empId });
}

/** Одноразовий код: працівник надсилає його боту й прив'язується сам. */
function makeLinkCode(db, empId) {
  const code = crypto.randomInt(100000, 999999).toString();
  db.prepare('UPDATE employees SET link_code = ? WHERE id = ?').run(code, empId);
  return code;
}
function redeemCode(db, code, tgId) {
  const emp = db.prepare('SELECT * FROM employees WHERE link_code = ? AND active = 1').get(String(code).trim());
  if (!emp) return { ok: false, reason: 'Код не знайдено або вже використано' };
  const r = link(db, emp.id, tgId, null);
  return r.ok ? { ok: true, emp: byId(db, emp.id) } : r;
}

function add(db, { name, pay_type = 'hourly', rate = 0, gender = 'f', role = 'employee' }, actorId) {
  const r = db.prepare('INSERT INTO employees (name, role, pay_type, rate, gender) VALUES (?, ?, ?, ?, ?)').run(name.trim(), role, pay_type, rate, gender);
  db.audit(actorId, 'employee.add', { id: r.lastInsertRowid, name, pay_type, rate });
  return byId(db, r.lastInsertRowid);
}
function setRate(db, empId, rate, actorId) {
  const before = byId(db, empId);
  db.prepare('UPDATE employees SET rate = ? WHERE id = ?').run(rate, empId);
  db.audit(actorId, 'employee.rate', { empId, from: before && before.rate, to: rate });
}
function setRole(db, empId, role, actorId) {
  db.prepare('UPDATE employees SET role = ? WHERE id = ?').run(role, empId);
  db.audit(actorId, 'employee.role', { empId, role });
}
function setActive(db, empId, active, actorId) {
  db.prepare('UPDATE employees SET active = ? WHERE id = ?').run(active ? 1 : 0, empId);
  db.audit(actorId, 'employee.active', { empId, active });
}
function rename(db, empId, name, actorId) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (clean.length < 2) return { ok: false, reason: "Ім'я закоротке" };
  const before = byId(db, empId); if (!before) return { ok: false, reason: 'Працівника не знайдено' };
  const dup = db.prepare('SELECT id FROM employees WHERE lower(name) = lower(?) AND id <> ? AND active = 1').get(clean, empId);
  if (dup) return { ok: false, reason: `Працівник «${clean}» уже є` };
  db.prepare('UPDATE employees SET name = ? WHERE id = ?').run(clean, empId);
  db.audit(actorId, 'employee.rename', { empId, from: before.name, to: clean });
  return { ok: true, before: before.name, emp: byId(db, empId) };
}
/** Чи є в працівника історія (зміни або операції). З історією видаляти не можна — лише прибрати зі списку. */
function hasHistory(db, empId) {
  return db.prepare('SELECT (SELECT COUNT(*) FROM shifts WHERE emp_id = ?) + (SELECT COUNT(*) FROM ledger WHERE emp_id = ?) c').get(empId, empId).c > 0;
}
/** Видалити назавжди — тільки запис без історії (помилково створений або дубль). */
function remove(db, empId, actorId) {
  const e = byId(db, empId); if (!e) return { ok: false, reason: 'Працівника не знайдено' };
  if (e.role === 'owner') return { ok: false, reason: 'Власника видалити не можна' };
  if (hasHistory(db, empId)) return { ok: false, reason: 'У працівника є зміни або операції — його можна лише прибрати зі списку, історія збережеться' };
  db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
  db.audit(actorId, 'employee.delete', { empId, name: e.name });
  return { ok: true, emp: e };
}

const payText = (e) => (e.pay_type === 'hourly' ? `${e.rate} грн/год` : e.pay_type === 'daily' ? `${e.rate} грн/день` : e.pay_type === 'monthly' ? `${e.rate} грн/міс` : 'без зарплати');
const roleText = (e) => (e.role === 'owner' ? 'власник' : e.role === 'coowner' ? 'співвласник (повні права)' : e.role === 'admin' ? 'адміністратор' : e.role === 'desk' ? 'рецепція (спільний акаунт, лише звіти)' : 'працівник');
const came = (e) => (e.gender === 'm' ? 'Прийшов' : 'Прийшла');
const left = (e) => (e.gender === 'm' ? 'Пішов' : 'Пішла');

module.exports = { isAdmin, isOwner, isDesk, isDeskName, list, byId, byTelegram, owner, admins, link, unlink, makeLinkCode, redeemCode, add, setRate, setRole, setActive, rename, hasHistory, remove, payText, roleText, came, left };
