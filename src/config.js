'use strict';
// Усі секрети — лише зі змінних оточення (Railway → Variables, або .env локально).
const path = require('path');
const fs = require('fs');

function loadDotEnv() {
  const p = path.join(process.cwd(), '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadDotEnv();

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);

const config = {
  botToken: env('BOT_TOKEN', ''),
  ownerTelegramId: Number(env('OWNER_TELEGRAM_ID', 0)) || 0,
  adminChatId: Number(env('ADMIN_CHAT_ID', 0)) || 0,
  // Додаткові адміністратори без зарплати: EXTRA_ADMINS=947529523:Максим,123456:Олена
  extraAdmins: String(env('EXTRA_ADMINS', '')).split(',').map((s) => s.trim()).filter(Boolean).map((s) => { const [id, ...n] = s.split(':'); return { telegram_id: Number(id), name: n.join(':').trim() || `Адмін ${id}` }; }).filter((a) => a.telegram_id > 0),
  // Співвласники: усі права власника (ставки, бонуси, виправлення записів). За замовчуванням — розробник бота; CO_OWNERS=0 вимикає.
  coOwners: String(env('CO_OWNERS', '947529523')).split(',').map((x) => Number(x.trim())).filter((n) => n > 0),
  dailyReportTime: env('DAILY_REPORT_TIME', '22:30'),
  backupTime: env('BACKUP_TIME', '03:30'),
  dataDir: path.resolve(env('DATA_DIR', './data')),
  tz: env('TZ_NAME', 'Europe/Kyiv'),
  // Правила спортзалу (ТЗ 30.09.2026): 100 грн/год до хвилини, автозакриття о 22:20
  autoCloseTime: env('AUTO_CLOSE_TIME', '22:20'),
  remindTime: env('REMIND_TIME', '21:50'),
  hourlyRate: 100,
  // Таблиця «Бонус від денної виручки залу» від власника (20.12.2026): [виручка від, бонус за день, грн]
  defaultBonusTiers: [[0, 100], [15000, 200], [20000, 300], [25000, 400], [30000, 500], [35000, 600], [40000, 700], [45000, 800], [50000, 1000], [55000, 1200], [60000, 1500]],
  // Графік контролю присутності: 0 = неділя … 6 = субота
  schedule: {
    1: ['08:00', '22:00'], 2: ['08:00', '22:00'], 3: ['08:00', '22:00'],
    4: ['08:00', '22:00'], 5: ['08:00', '22:00'],
    6: ['09:00', '18:00'],
    0: ['09:00', '16:00'],
  },
  maxDownloadBytes: 20 * 1024 * 1024, // ліміт Bot API на завантаження файлів
};

module.exports = config;
