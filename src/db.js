'use strict';
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');
const { isDeskName } = require('./employees');
const T = require('./time');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'employee',      -- employee | desk | admin | coowner | owner
  pay_type TEXT NOT NULL DEFAULT 'daily',     -- daily | monthly | none
  rate INTEGER NOT NULL DEFAULT 0,            -- грн за день або за місяць
  gender TEXT NOT NULL DEFAULT 'f',           -- f | m — для підписів кнопок
  telegram_id INTEGER UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  link_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY,
  emp_id INTEGER NOT NULL REFERENCES employees(id),
  date TEXT NOT NULL,                         -- київська дата початку
  started_at TEXT NOT NULL,
  ended_at TEXT,
  auto_closed INTEGER NOT NULL DEFAULT 0,
  start_outside INTEGER NOT NULL DEFAULT 0,
  end_outside INTEGER NOT NULL DEFAULT 0,
  edited_by INTEGER,
  edit_note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_shift ON shifts(emp_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS shifts_date ON shifts(date);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY,
  emp_id INTEGER NOT NULL REFERENCES employees(id),
  type TEXT NOT NULL,                         -- advance | payout | fine | bonus
  amount INTEGER NOT NULL,
  comment TEXT,
  admin_id INTEGER,
  idem_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ref_date TEXT,                              -- київська дата, до якої належить операція
  auto INTEGER NOT NULL DEFAULT 0,            -- 1 = бонус, нарахований автоматично з виручки
  edited_by INTEGER,
  edited_at TEXT,
  deleted_at TEXT,                            -- м'яке видалення: запис лишається в історії, у суми не входить
  deleted_by INTEGER
);
CREATE TABLE IF NOT EXISTS revenue (
  date TEXT PRIMARY KEY,                      -- київська дата
  amount INTEGER NOT NULL,
  comment TEXT,
  entered_by INTEGER,
  author TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  emp_id INTEGER,
  telegram_id INTEGER,
  author TEXT,
  date TEXT NOT NULL,
  kind TEXT NOT NULL,                         -- photo | document | text
  file_id TEXT,
  file_unique_id TEXT,
  file_name TEXT,
  mime TEXT,
  size INTEGER,
  local_path TEXT,
  comment TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS reports_date ON reports(date);
CREATE TABLE IF NOT EXISTS sent_log (
  key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  admin_id INTEGER,
  author TEXT,
  text TEXT,
  delivered_owner INTEGER NOT NULL DEFAULT 0,
  delivered_group INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS ai_usage (
  month TEXT PRIMARY KEY,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS help (
  id INTEGER PRIMARY KEY,
  section TEXT NOT NULL,                      -- Level Nine | Instasport | …
  title TEXT NOT NULL,
  body TEXT,
  media TEXT,                                 -- JSON [{kind, file_id}]
  ord INTEGER NOT NULL DEFAULT 0,
  updated_by INTEGER,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

// Склад на 20.12.2026: Юліанна, Юлія, Яна, Софія (Ірину прибрано)
const STAFF = ['Юлія', 'Юліанна', 'Яна', 'Софія'];
const SEED = [
  ...STAFF.map((name) => ({ name, role: 'employee', pay_type: 'hourly', rate: config.hourlyRate, gender: 'f' })),
  { name: 'Власник', role: 'owner', pay_type: 'none', rate: 0, gender: 'm' },
];
const SCHEMA_V = 5;
const defaultRules = () => JSON.stringify({ split: 'each', tiers: (config.defaultBonusTiers || []).map(([from, value]) => ({ from, unit: 'uah', value })) });
const hasRules = (db) => { try { return (JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'bonus_rules'").get()?.value || 'null')?.tiers || []).length > 0; } catch (_) { return false; } };
const putRules = (db) => { if ((config.defaultBonusTiers || []).length) db.prepare("INSERT INTO settings (key, value) VALUES ('bonus_rules', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(defaultRules()); };

/** Міграції для баз, створених попередніми версіями. */
function migrate(db, file) {
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const rc = cols('reports');
  if (!rc.includes('category')) db.exec("ALTER TABLE reports ADD COLUMN category TEXT NOT NULL DEFAULT 'cash'"); // cash | photo | problem
  if (!rc.includes('status')) db.exec("ALTER TABLE reports ADD COLUMN status TEXT NOT NULL DEFAULT 'new'");        // new | done (для проблем)
  if (!rc.includes('msg_id')) db.exec('ALTER TABLE reports ADD COLUMN msg_id INTEGER');
  const lc = cols('ledger');
  if (!lc.includes('ref_date')) db.exec('ALTER TABLE ledger ADD COLUMN ref_date TEXT');
  if (!lc.includes('auto')) db.exec('ALTER TABLE ledger ADD COLUMN auto INTEGER NOT NULL DEFAULT 0');
  if (!lc.includes('edited_by')) db.exec('ALTER TABLE ledger ADD COLUMN edited_by INTEGER');
  if (!lc.includes('edited_at')) db.exec('ALTER TABLE ledger ADD COLUMN edited_at TEXT');
  if (!lc.includes('deleted_at')) db.exec('ALTER TABLE ledger ADD COLUMN deleted_at TEXT');
  if (!lc.includes('deleted_by')) db.exec('ALTER TABLE ledger ADD COLUMN deleted_by INTEGER');
  // старі операції не мали дати — беремо київську дату створення
  const upd = db.prepare('UPDATE ledger SET ref_date = ? WHERE id = ?');
  for (const r of db.prepare('SELECT id, created_at FROM ledger WHERE ref_date IS NULL').all()) upd.run(T.parts(new Date(r.created_at)).date, r.id);
  db.exec('CREATE INDEX IF NOT EXISTS ledger_ref ON ledger(ref_date)');

  const setV = (n) => db.prepare("INSERT INTO settings (key, value) VALUES ('schema_v', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n));
  if (db.prepare('SELECT COUNT(*) c FROM employees').get().c === 0) { if (!hasRules(db)) putRules(db); setV(SCHEMA_V); return; } // нова база: сід нижче вже актуальний
  const v = Number(db.prepare("SELECT value FROM settings WHERE key = 'schema_v'").get()?.value || 0);
  if (v < SCHEMA_V && file && file !== ':memory:') {
    // копія бази перед зміною складу — на випадок, якщо щось піде не так
    try {
      const dir = path.join(path.dirname(file), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, `before-v${SCHEMA_V}-${Date.now()}.sqlite`);
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    } catch (e) { console.error('pre-migration backup failed', e.message); }
  }
  if (v < 2) {
    // ТЗ 30.09.2026: Юлія та Ірина — 100 грн/год; прибиральника у списку немає → деактивуємо (можна повернути в 👥)
    db.prepare("UPDATE employees SET pay_type = 'hourly', rate = ? WHERE pay_type = 'daily'").run(config.hourlyRate);
    db.prepare("UPDATE employees SET active = 0 WHERE name = 'Прибиральник' AND pay_type = 'monthly'").run();
  }
  if (v < 3) {
    // ТЗ 20.12.2026: Ірину прибрати; у складі Юліанна, Юлія, Яна, Софія. Історія Ірини зберігається.
    db.prepare("UPDATE employees SET active = 0 WHERE name = 'Ірина' AND role = 'employee'").run();
    const norm = (x) => String(x || '').trim().toLowerCase();
    const have = db.prepare("SELECT id, name, active FROM employees WHERE pay_type <> 'none'").all();
    for (const name of STAFF) {
      const e = have.find((x) => norm(x.name) === norm(name));
      if (e) { if (!e.active) db.prepare('UPDATE employees SET active = 1 WHERE id = ?').run(e.id); continue; }
      // додаємо лише якщо власник ще не завів четвірку сам (можливо, з іншим написанням імені)
      const paid = db.prepare("SELECT COUNT(*) c FROM employees WHERE active = 1 AND pay_type <> 'none'").get().c;
      if (paid < STAFF.length) db.prepare("INSERT INTO employees (name, role, pay_type, rate, gender) VALUES (?, 'employee', 'hourly', ?, 'f')").run(name, config.hourlyRate);
    }
  }
  if (v < 4) {
    // 20.12.2026: «Юліанна» — це працівниця, яка працює з вересня (її запис досі звався «Юлія»), а «Юлія» — нова.
    // Міняємо імена місцями лише в однозначному випадку: у «Юлії» є зміни, а «Юліанна» — порожній неприв'язаний запис.
    const withShifts = db.prepare("SELECT e.id FROM employees e WHERE e.name = 'Юлія' AND e.active = 1 AND EXISTS (SELECT 1 FROM shifts s WHERE s.emp_id = e.id)").all();
    const empty = db.prepare("SELECT e.id FROM employees e WHERE e.name = 'Юліанна' AND e.telegram_id IS NULL AND NOT EXISTS (SELECT 1 FROM shifts s WHERE s.emp_id = e.id) AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.emp_id = e.id)").all();
    if (withShifts.length === 1 && empty.length === 1) {
      db.prepare("UPDATE employees SET name = 'Юлія' WHERE id = ?").run(empty[0].id);
      db.prepare("UPDATE employees SET name = 'Юліанна' WHERE id = ?").run(withShifts[0].id);
      db.prepare("INSERT INTO audit (actor_id, action, details) VALUES (NULL, 'employee.rename', ?)").run(JSON.stringify({ migration: 4, renamed: { [withShifts[0].id]: 'Юлія → Юліанна', [empty[0].id]: 'Юліанна → Юлія' } }));
    }
    // таблиця бонусів від власника — якщо він ще не задав своїх умов
    if (!hasRules(db)) putRules(db);
  }
  if (v < 5) {
    // 20.12.2026: акаунт Telegram на комп'ютері зали — спільний, за ним сидять працівники. Права адміністратора
    // (чужі зарплати, аванси, штрафи) йому не потрібні: лишаємо тільки звіти. Власник може повернути права кнопкою 👑.
    const ids = (config.extraAdmins || []).filter((a) => isDeskName(a.name)).map((a) => a.telegram_id);
    for (const e of db.prepare("SELECT id, name, telegram_id FROM employees WHERE role = 'admin' AND pay_type = 'none'").all()) {
      if (!isDeskName(e.name) || !ids.includes(e.telegram_id)) continue;
      db.prepare("UPDATE employees SET role = 'desk' WHERE id = ?").run(e.id);
      db.prepare("INSERT INTO audit (actor_id, action, details) VALUES (NULL, 'employee.role', ?)").run(JSON.stringify({ migration: 5, empId: e.id, role: 'desk' }));
    }
  }
  if (v < SCHEMA_V) setV(SCHEMA_V);
}

function open(file) {
  const dbFile = file || path.join(config.dataDir, 'levelnine.sqlite');
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db, dbFile);
  if (db.prepare('SELECT COUNT(*) c FROM employees').get().c === 0) {
    const ins = db.prepare('INSERT INTO employees (name, role, pay_type, rate, gender) VALUES (@name, @role, @pay_type, @rate, @gender)');
    for (const e of SEED) ins.run(e);
  }
  if (config.ownerTelegramId) {
    // OWNER_TELEGRAM_ID — головний: змінили змінну → власником стає цей акаунт
    const taken = db.prepare('SELECT id, role FROM employees WHERE telegram_id = ?').get(config.ownerTelegramId);
    if (!taken) db.prepare("UPDATE employees SET telegram_id = ? WHERE role = 'owner'").run(config.ownerTelegramId);
  }
  for (const a of config.extraAdmins || []) {
    const has = db.prepare('SELECT id, role FROM employees WHERE telegram_id = ?').get(a.telegram_id);
    // лише створюємо запис: далі роль змінює власник кнопками, і перезапуск її не повертає
    if (!has) db.prepare("INSERT INTO employees (name, role, pay_type, rate, gender, telegram_id) VALUES (?, ?, 'none', 0, 'm', ?)").run(a.name, isDeskName(a.name) ? 'desk' : 'admin', a.telegram_id);
  }
  // співвласник — лише якщо така людина вже є в базі (нових записів не створюємо)
  for (const id of config.coOwners || []) db.prepare("UPDATE employees SET role = 'coowner' WHERE telegram_id = ? AND role IN ('employee','admin')").run(id);
  db.file = dbFile;
  db.setting = (k, v) => {
    if (v === undefined) { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k); return r ? r.value : null; }
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v === null ? null : String(v));
  };
  db.audit = (actor_id, action, details) => db.prepare('INSERT INTO audit (actor_id, action, details) VALUES (?, ?, ?)').run(actor_id || null, action, details ? JSON.stringify(details) : null);
  return db;
}

module.exports = { open, SEED };
