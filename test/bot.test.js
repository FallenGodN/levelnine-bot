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
const V = require('../src/revenue');
const { createBot, B } = require('../src/bot');
const { createNotifier } = require('../src/notify');
const { createScheduler } = require('../src/scheduler');
const config = require('../src/config');

const OWNER = 1000, GROUP = -100500, YU = 2001, IR = 2002;
const at = (date, time) => new Date(T.kyivToIso(date, time));

async function harness({ group = true } = {}) {
  const db = open(':memory:');
  E.link(db, E.owner(db).id, OWNER, null);
  if (group) db.setting('admin_chat_id', String(GROUP));
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ln9-'));
  const deps = {};
  const bot = createBot({
    token: 'test', db, deps,
    botInfo: { id: 1, is_bot: true, first_name: 'T', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false },
    download: async (fileId, dest) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, `file:${fileId}`); return dest; },
  });
  const calls = [];
  const failing = new Set();
  let mid = 1;
  bot.api.config.use(async (prev, method, payload) => {
    calls.push({ method, payload });
    if (payload && failing.has(Number(payload.chat_id))) return { ok: false, error_code: 403, description: 'Forbidden: bot was blocked' };
    if (method.startsWith('send')) return { ok: true, result: { message_id: mid++, chat: { id: payload.chat_id, type: 'private' }, date: 0, text: payload.text } };
    if (method === 'getFile') return { ok: true, result: { file_id: payload.file_id, file_unique_id: 'u', file_path: 'photos/x.jpg' } };
    return { ok: true, result: true };
  });
  const notify = createNotifier({ api: bot.api, db });
  let clock = null;
  const scheduler = createScheduler({ db, notify, api: bot.api, now: () => clock || new Date() });
  Object.assign(deps, { notify, scheduler });

  let n = 100;
  const from = (id) => ({ id, is_bot: false, first_name: `U${id}` });
  const text = (uid, t, chat) => bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 0, chat: chat || { id: uid, type: 'private' }, from: from(uid), text: t, entities: t.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: t.split(' ')[0].length }] : undefined } });
  const cb = (uid, data, chat) => bot.handleUpdate({ update_id: n++, callback_query: { id: `q${n}`, from: from(uid), chat_instance: 'ci', data, message: { message_id: n, date: 0, chat: chat || { id: uid, type: 'private' }, text: 'm' } } });
  const photo = (uid, caption) => bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 0, chat: { id: uid, type: 'private' }, from: from(uid), caption, photo: [{ file_id: 'small', file_unique_id: 'us', width: 90, height: 90, file_size: 100 }, { file_id: `big${n}`, file_unique_id: `ub${n}`, width: 1280, height: 960, file_size: 200000 }] } });
  const video = (uid, caption) => bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 0, chat: { id: uid, type: 'private' }, from: from(uid), caption, video: { file_id: `vid${n}`, file_unique_id: `uv${n}`, width: 1280, height: 720, duration: 5, mime_type: 'video/mp4', file_size: 500000 } } });
  const doc = (uid, file_name, mime_type, size = 5000) => bot.handleUpdate({ update_id: n++, message: { message_id: n, date: 0, chat: { id: uid, type: 'private' }, from: from(uid), document: { file_id: `doc${n}`, file_unique_id: `ud${n}`, file_name, mime_type, file_size: size } } });
  const sent = (chatId) => calls.filter((c) => c.method === 'sendMessage' && Number(c.payload.chat_id) === chatId).map((c) => c.payload);
  const last = (chatId) => { const s = sent(chatId); return s[s.length - 1]; };
  const lastText = (chatId) => (last(chatId) || {}).text || '';
  const kbTexts = (p) => JSON.stringify((p && p.reply_markup) || {});
  const answers = () => calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.payload.text || '');
  return { db, bot, calls, failing, text, cb, photo, video, doc, sent, last, lastText, kbTexts, answers, scheduler, notify, setClock: (d) => { clock = d; } };
}

test('unlinked user sees their ID; owner gets the admin menu without any AI button', async () => {
  const h = await harness();
  await h.text(5555, '/start');
  assert.match(h.lastText(5555), /Telegram ID: <code>5555<\/code>/);
  await h.text(OWNER, '/start');
  assert.match(h.lastText(OWNER), /Вітаю, Власник/);
  const kb = h.kbTexts(h.last(OWNER));
  for (const b of [B.panel, B.revenue, B.payroll, B.ops, B.advance, B.payout, B.fine, B.bonus, B.employees, B.shifts, B.reports, B.monthly, B.cash, B.problem, B.help, B.alarm, B.settings, '🟢 Прийшов']) assert.ok(kb.includes(b), `missing ${b}`);
  assert.strictEqual(B.panel, '👑 Кабінет');
  assert.doesNotMatch(kb, /AI/);
});

test('linking by code, attendance to the minute, owner + group notified, employee menu', async () => {
  const h = await harness();
  await h.text(OWNER, B.employees);
  await h.cb(OWNER, 'em:v:1');
  await h.cb(OWNER, 'em:code:1');
  const code = h.sent(OWNER)[h.sent(OWNER).length - 2].text.match(/<code>(\d{6})<\/code>/)[1];
  // друге повідомлення — готове для пересилання, з посиланням в один тап
  assert.match(h.lastText(OWNER), new RegExp(`Натисни посилання і потім кнопку Start[\\s\\S]*https://t\\.me/test_bot\\?start=${code}$`));
  await h.text(YU, `/start ${code}`); // саме це надсилає Telegram, коли працівник відкрив посилання і натиснув Start
  assert.match(h.lastText(YU), /Ви — <b>Юлія<\/b>/);
  // посилання одноразове: другий акаунт за ним уже не прив'яжеться
  await h.text(7777, `/start ${code}`);
  assert.match(h.lastText(7777), /Код не знайдено або вже використано/);
  const kb = h.kbTexts(h.last(YU));
  for (const b of ['🟢 Прийшла', '🔴 Пішла', B.stats, B.salary, B.cash, B.photo, B.problem, B.help]) assert.ok(kb.includes(b), `missing ${b}`);
  assert.doesNotMatch(kb, /ТЕРМІНОВО|Кабінет|Штраф|Виручка|Операції/);
  assert.match(h.lastText(GROUP), /Юлія прив'язав/);
  assert.match(h.lastText(OWNER), /Юлія прив'язав/); // owner gets it too

  await h.text(YU, '🟢 Прийшла');
  assert.match(h.lastText(YU), /Прихід відмічено/);
  assert.match(h.lastText(GROUP), /🟢 <b>Юлія<\/b> прийшла/);
  assert.match(h.lastText(OWNER), /🟢 <b>Юлія<\/b> прийшла/);
  await h.text(YU, '🟢 Прийшла');
  assert.match(h.lastText(YU), /вже відкрита/);
  assert.strictEqual(h.db.prepare('SELECT COUNT(*) c FROM shifts').get().c, 1);
  // make the shift 2 h 30 min long, then close
  h.db.prepare('UPDATE shifts SET started_at = ?').run(new Date(Date.now() - 150 * 60000).toISOString());
  await h.text(YU, '🔴 Пішла');
  assert.match(h.lastText(YU), /Зміну закрито[\s\S]*2 год 30 хв · 250 грн/);
  assert.match(h.lastText(OWNER), /пішла[\s\S]*2 год 30 хв · 250 грн/);
  await h.text(YU, '💰 Моя зарплата');
  const sal = h.sent(YU)[h.sent(YU).length - 2].text;
  assert.match(sal, /Сьогодні: 2 год 30 хв · 250 грн\nЦей тиждень \(\d\d\.\d\d–\d\d\.\d\d\): 2 год 30 хв · 250 грн/);
  assert.match(sal, /Відпрацьовано: <b>2 год 30 хв<\/b>[\s\S]*Нараховано за місяць: <b>250 грн<\/b>/);
  assert.match(h.kbTexts(h.last(YU)), /my:ops/);
  await h.text(YU, '📊 Моя статистика');
  assert.match(h.lastText(YU), /Відпрацьовано: <b>2 год 30 хв<\/b> · 250 грн/);
});

test('advance flow: confirmation, double tap ignored, employee cannot use it', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null);
  await h.text(OWNER, B.advance);
  assert.match(h.kbTexts(h.last(OWNER)), /led:emp:1/);
  assert.doesNotMatch(h.kbTexts(h.last(OWNER)), /led:emp:5/); // the owner is not payable
  await h.cb(OWNER, 'led:emp:1');
  await h.text(OWNER, '1000');
  await h.text(OWNER, 'за тиждень');
  const nonce = h.kbTexts(h.last(OWNER)).match(/led:ok:([0-9a-f]+)/)[1];
  await h.cb(OWNER, `led:ok:${nonce}`);
  assert.match(h.lastText(OWNER), /Аванс <b>1 000 грн<\/b> для <b>Юлія<\/b> записано/);
  assert.match(h.lastText(GROUP), /➕ Аванс 1 000 грн — Юлія \(за тиждень\)/);
  await h.cb(OWNER, `led:ok:${nonce}`);
  assert.strictEqual(h.db.prepare('SELECT COUNT(*) c FROM ledger').get().c, 1);
  assert.ok(h.answers().some((t) => /вже виконано/.test(t)));
  await h.text(YU, B.advance);
  assert.match(h.lastText(YU), /Оберіть дію/);
  await h.text(YU, B.salary);
  assert.match(h.sent(YU)[h.sent(YU).length - 2].text, /Аванси за місяць: 1 000 грн[\s\S]*Залишок до виплати: -1 000 грн/);
  assert.match(h.lastText(YU), /Останні операції<\/b>\n➕ \d\d\.\d\d\.\d{4} · аванс 1 000 грн · за тиждень/);
});

test('reports: photo defaults to фото-звіт, cash flow, video problem, reclassify, list, done, owner gets media', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null);
  // plain photo → фото-звіт
  await h.photo(YU, 'вітрина');
  const saved = h.sent(YU)[h.sent(YU).length - 2];
  assert.match(saved.text, /📷 Фото-звіт <b>#1<\/b> збережено[\s\S]*вітрина/);
  assert.match(h.kbTexts(saved), /rp:cat:1:cash[\s\S]*rp:cat:1:problem/);
  assert.match(h.lastText(OWNER), /📷 Фото-звіт #1 від Юлія/);
  assert.ok(h.calls.some((c) => c.method === 'sendPhoto' && Number(c.payload.chat_id) === OWNER));
  assert.ok(h.calls.some((c) => c.method === 'sendPhoto' && Number(c.payload.chat_id) === GROUP));
  // cash flow
  await h.text(YU, B.cash);
  await h.photo(YU);
  assert.strictEqual(R.byId(h.db, 2).category, 'cash');
  assert.match(h.lastText(GROUP), /💵 Звіт каси #2 від Юлія/);
  assert.match(h.lastText(YU), /вкажіть <b>денну виручку<\/b>/); // після звіту каси бот питає виручку
  // problem with description + video
  await h.text(YU, B.problem);
  assert.match(h.lastText(YU), /Опишіть проблему/);
  await h.text(YU, 'Тече кран у душі');
  await h.video(YU);
  const pr = R.byId(h.db, 3);
  assert.deepStrictEqual([pr.category, pr.kind, pr.comment, pr.status], ['problem', 'video', 'Тече кран у душі', 'new']);
  assert.match(h.lastText(OWNER), /🚨 <b>ПРОБЛЕМА #3<\/b> від Юлія[\s\S]*Тече кран/);
  assert.ok(h.calls.some((c) => c.method === 'sendVideo' && Number(c.payload.chat_id) === OWNER));
  // problem without media
  await h.text(YU, B.problem); await h.text(YU, 'Немає паперу'); await h.text(YU, B.done);
  assert.deepStrictEqual([R.byId(h.db, 4).category, R.byId(h.db, 4).kind], ['problem', 'text']);
  // reclassify #1 as cash
  await h.cb(YU, 'rp:cat:1:cash');
  assert.strictEqual(R.byId(h.db, 1).category, 'cash');
  // admin views + resolves
  await h.text(OWNER, B.reports);
  assert.match(h.kbTexts(h.last(OWNER)), /rv:problems/);
  await h.cb(OWNER, 'rv:problems');
  assert.match(h.sent(OWNER).map((p) => p.text).join('\n'), /Відкриті проблеми<\/b> — 2/);
  assert.ok(h.calls.some((c) => c.method === 'sendVideo' && Number(c.payload.chat_id) === OWNER && /rp:done:3/.test(JSON.stringify(c.payload.reply_markup))));
  await h.cb(OWNER, 'rp:done:3');
  assert.strictEqual(R.byId(h.db, 3).status, 'done');
  assert.strictEqual(R.openProblems(h.db).length, 1);
  // employee cannot resolve
  await h.cb(YU, 'rp:done:4');
  assert.strictEqual(R.byId(h.db, 4).status, 'new');
  // by date
  await h.cb(OWNER, 'rv:date:all'); await h.text(OWNER, '01.01.2020');
  assert.match(h.lastText(OWNER), /нічого немає/);
  // oversized document keeps only the link
  await h.doc(OWNER, 'huge.pdf', 'application/pdf', 30 * 1024 * 1024);
  assert.strictEqual(R.byId(h.db, 5).local_path, null);
});

test('help base: empty for employee, admin adds an article with photos, employee reads it, edit and delete', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null);
  await h.text(YU, B.help);
  assert.match(h.lastText(YU), /Інструкцій ще немає/);
  assert.doesNotMatch(h.kbTexts(h.last(YU)), /hp:add/);
  await h.text(OWNER, B.help);
  assert.match(h.kbTexts(h.last(OWNER)), /hp:add/);
  await h.cb(OWNER, 'hp:add');
  await h.text(OWNER, 'Instasport');
  await h.text(OWNER, 'Як продати абонемент');
  await h.text(OWNER, 'Крок 1: відкрити клієнта. Крок 2: Продати.');
  await h.photo(OWNER); await h.photo(OWNER);
  assert.match(h.lastText(OWNER), /Додано \(2\)/);
  await h.text(OWNER, B.done);
  const H = require('../src/help');
  const art = H.list(h.db, 'Instasport')[0];
  assert.strictEqual(art.title, 'Як продати абонемент');
  assert.strictEqual(H.media(H.byId(h.db, art.id)).length, 2);
  assert.strictEqual(h.db.prepare('SELECT COUNT(*) c FROM reports').get().c, 0); // photos went to the article, not to reports
  // employee reads
  await h.text(YU, B.help);
  assert.match(h.kbTexts(h.last(YU)), /Instasport \(1\)/);
  await h.cb(YU, 'hp:sec:Instasport');
  await h.cb(YU, `hp:art:${art.id}`);
  assert.match(h.lastText(YU), /Як продати абонемент[\s\S]*Крок 1/);
  assert.strictEqual(h.calls.filter((c) => c.method === 'sendPhoto' && Number(c.payload.chat_id) === YU).length, 2);
  assert.doesNotMatch(h.kbTexts(h.last(YU)), /hp:edit/);
  // admin edits text, adds media, deletes
  await h.cb(OWNER, `hp:edit:${art.id}`); await h.text(OWNER, 'Новий текст');
  assert.strictEqual(H.byId(h.db, art.id).body, 'Новий текст');
  await h.cb(OWNER, `hp:media:${art.id}`); await h.video(OWNER); await h.text(OWNER, B.done);
  assert.strictEqual(H.media(H.byId(h.db, art.id)).length, 3);
  await h.cb(OWNER, `hp:del:${art.id}`); await h.cb(OWNER, `hp:delok:${art.id}`);
  assert.strictEqual(H.byId(h.db, art.id), null);
});

test('manager cabinet: all employees with hours, pay, bonuses, fines, advances, staff cost; day / week / month', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null);
  const yu = E.byId(h.db, 1);
  S.start(h.db, yu, new Date(Date.now() - 90 * 60000)); // 1 h 30 on shift now
  const yl = E.byId(h.db, 2); const own = E.owner(h.db).id;
  const d = T.parts().date;
  S.start(h.db, yl, at(d, '00:10')); S.end(h.db, yl, at(d, '02:10')); // 2 h today
  R.add(h.db, { date: d, kind: 'photo', category: 'cash', author: 'Юліанна' });
  R.add(h.db, { date: d, kind: 'text', category: 'problem', author: 'Юліанна', comment: 'зламався замок' });
  P.addLedger(h.db, { emp_id: 2, type: 'fine', amount: 50, admin_id: own, idem_key: 'f1', ref_date: d });
  P.addLedger(h.db, { emp_id: 2, type: 'advance', amount: 100, admin_id: own, idem_key: 'a1', ref_date: d });
  V.setRules(h.db, { split: 'each', tiers: [{ from: 1000, unit: 'uah', value: 80 }] }, own);
  V.set(h.db, d, 4000, { by: own, author: 'Власник' }); // бонус 80 грн кожному з двох
  await h.text(OWNER, B.panel);
  let t = h.lastText(OWNER);
  assert.match(t, /Кабінет керівника<\/b> · \S+ \d{4}/); // за замовчуванням місяць
  assert.match(t, /Зараз працюють:<\/b>\n• Юлія — з \d\d:\d\d · 1 год 30 хв · 150 грн/);
  assert.match(t, /<b>Юлія<\/b> — 1 год 30 хв\n  за години 150 грн · бонуси 80 грн · штрафи 0 грн · <b>нараховано 230 грн<\/b>\n  аванси 0 грн · виплати 0 грн · до виплати <b>230 грн<\/b>/);
  assert.match(t, /<b>Юліанна<\/b> — 2 год 00 хв\n  за години 200 грн · бонуси 80 грн · штрафи 50 грн · <b>нараховано 230 грн<\/b>\n  аванси 100 грн · виплати 0 грн · до виплати <b>130 грн<\/b>/);
  assert.match(t, /<b>Яна<\/b> — 0 год 00 хв[\s\S]*<b>Софія<\/b> — 0 год 00 хв/); // усі працівники
  assert.match(t, /Разом:<\/b> 3 год 30 хв · за години 350 грн · бонуси 160 грн · штрафи 50 грн · аванси 100 грн · виплати 0 грн/);
  assert.match(t, /Витрати на персонал: 460 грн<\/b>\nВиручка за період: 4 000 грн · персонал 12 % виручки\nУсього до виплати зараз: <b>360 грн<\/b>/);
  assert.match(t, /Звіти сьогодні:<\/b> каса 1 · фото 0/);
  assert.match(t, /Відкриті проблеми:<\/b> 1\n• #2 · 🚨 Проблема[\s\S]*зламався замок/);
  assert.match(h.kbTexts(h.last(OWNER)), /cab:day[\s\S]*cab:week[\s\S]*• Місяць •[\s\S]*rev:m:[\s\S]*op:l:all:0[\s\S]*rv:problems/);
  await h.cb(OWNER, 'cab:day');
  t = h.lastText(OWNER);
  assert.match(t, /Кабінет керівника<\/b> · сьогодні, \d\d\.\d\d\.\d{4}/);
  assert.match(t, /Витрати на персонал: 460 грн/);
  await h.cb(OWNER, 'cab:week');
  assert.match(h.lastText(OWNER), /Кабінет керівника<\/b> · тиждень \d\d\.\d\d–\d\d\.\d\d/);
  await h.text(OWNER, '👑 Панель'); // стара кнопка зі старої клавіатури теж працює
  assert.match(h.lastText(OWNER), /Кабінет керівника/);
  await h.text(OWNER, B.shifts);
  assert.match(h.kbTexts(h.last(OWNER)), /sh:w[\s\S]*hs:all[\s\S]*sh:fix/);
  await h.cb(OWNER, 'sh:w');
  assert.match(h.lastText(OWNER), /Юлія — з \d\d:\d\d · 1 год 30 хв · 150 грн/);
  await h.cb(OWNER, 'sh:fix');
  assert.match(h.kbTexts(h.last(OWNER)), /fx:emp:1/);
  // працівник не відкриє кабінет ні кнопкою, ні запитом
  const before = h.sent(YU).length;
  await h.cb(YU, 'cab:month'); await h.cb(YU, 'op:l:all:0'); await h.cb(YU, 'rev:m:2026-12'); await h.cb(YU, 'sal:e:2:2026-12');
  assert.strictEqual(h.sent(YU).length, before);
  await h.text(YU, B.panel);
  assert.match(h.lastText(YU), /Оберіть дію/);
});

test('alarm: confirmation, delivery reported honestly, failures not hidden', async () => {
  const h = await harness();
  E.link(h.db, 2, IR, null); E.setRole(h.db, 2, 'admin', null);
  await h.text(IR, B.alarm);
  await h.cb(IR, 'al:yes');
  await h.text(IR, 'Прорвало трубу в залі');
  assert.match(h.lastText(OWNER), /🚨🚨🚨 <b>ТЕРМІНОВО<\/b>\nВід: <b>Юліанна<\/b>[\s\S]*Прорвало трубу/);
  assert.match(h.lastText(IR), /✅ Доставлено власнику\n✅ Доставлено в адмін-чат/);
  h.failing.add(GROUP);
  await h.text(IR, B.alarm); await h.cb(IR, 'al:yes'); await h.text(IR, B.noText);
  assert.match(h.lastText(IR), /✅ Доставлено власнику\n❌ В адмін-чат НЕ доставлено/);
  E.link(h.db, 1, YU, null);
  await h.text(YU, B.alarm);
  assert.strictEqual(h.bot.flows.size, 0);
});

test('without a group everything still reaches the owner; daily report once', async () => {
  const h = await harness({ group: false });
  E.link(h.db, 1, YU, null);
  await h.text(YU, '🟢 Прийшла');
  assert.match(h.lastText(OWNER), /🟢 <b>Юлія<\/b> прийшла/);
  assert.strictEqual(h.sent(GROUP).length, 0);
  h.setClock(at('2026-09-21', '22:30'));
  let r = await h.scheduler.tick(at('2026-09-21', '22:30'));
  assert.strictEqual(r.daily, true);
  assert.match(h.lastText(OWNER), /Підсумок дня 21.09.2026/);
  r = await h.scheduler.tick(at('2026-09-21', '23:10'));
  assert.strictEqual(r.daily, false);
});

test('fix shift: change end time, add a shift manually, delete with confirmation', async () => {
  const h = await harness();
  const yu = E.byId(h.db, 1);
  const { shift } = S.start(h.db, yu, at('2026-09-21', '08:00'));
  await h.text(OWNER, B.fixShift);
  await h.cb(OWNER, 'fx:emp:1');
  await h.cb(OWNER, `fx:s:${shift.id}`);
  await h.cb(OWNER, `fx:en:${shift.id}`);
  await h.text(OWNER, '16:00');
  assert.match(h.lastText(OWNER), /Зміну виправлено: Юлія 21.09.2026 08:00–16:00/);
  assert.match(h.lastText(GROUP), /виправив\(ла\) зміну Юлія/);
  await h.cb(OWNER, 'fx:new:1');
  await h.text(OWNER, '20.09.2026'); await h.text(OWNER, '09:00'); await h.text(OWNER, '15:30');
  assert.match(h.lastText(OWNER), /Зміну додано: Юлія 20.09.2026 09:00–15:30/);
  await h.cb(OWNER, `fx:del:${shift.id}`);
  await h.cb(OWNER, `fx:delok:${shift.id}`);
  assert.strictEqual(h.db.prepare('SELECT COUNT(*) c FROM shifts').get().c, 1);
});

test('admin group via /chatid, settings, employees (hourly add, rate change owner-only), monthly + Excel', async () => {
  const h = await harness();
  h.db.setting('admin_chat_id', null);
  const g = { id: -777, type: 'supergroup' };
  await h.text(OWNER, '/chatid', g);
  await h.cb(OWNER, 'st:group:-777', g);
  assert.strictEqual(h.notify.groupId(), -777);
  await h.text(OWNER, B.settings);
  assert.match(h.lastText(OWNER), /Автозакриття зміни: о 22:20 · нагадування працівнику о 21:50/);
  assert.doesNotMatch(h.lastText(OWNER), /AI/);
  await h.cb(OWNER, 'st:time'); await h.text(OWNER, '21:15');
  assert.strictEqual(h.scheduler.reportTime(), '21:15');
  await h.cb(OWNER, 'em:add'); await h.text(OWNER, 'Олена'); await h.cb(OWNER, 'em:pt:hourly'); await h.text(OWNER, '120'); await h.cb(OWNER, 'em:g:f');
  const ol = h.db.prepare("SELECT * FROM employees WHERE name = 'Олена'").get();
  assert.deepStrictEqual([ol.pay_type, ol.rate], ['hourly', 120]);
  await h.cb(OWNER, 'em:rate:1'); await h.text(OWNER, '110');
  const nonce = h.kbTexts(h.last(OWNER)).match(/em:rateok:1:([0-9a-f]+)/)[1];
  await h.cb(OWNER, `em:rateok:1:${nonce}`);
  assert.strictEqual(E.byId(h.db, 1).rate, 110);
  E.link(h.db, 2, IR, null); E.setRole(h.db, 2, 'admin', null);
  await h.cb(IR, 'em:rate:1');
  assert.ok(h.answers().some((t) => /лише власник/.test(t)));
  await h.text(OWNER, B.monthly);
  assert.match(h.lastText(OWNER), /Місячний звіт[\s\S]*Разом:<\/b> 0 год 00 хв/);
  await h.cb(OWNER, `mr:x:${T.parts().month}`);
  assert.ok(h.calls.some((c) => c.method === 'sendDocument' && Number(c.payload.chat_id) === OWNER));
});

test('settings: version and update button', async () => {
  const h = await harness();
  let applied = 0, restarted = 0;
  h.bot.deps.updater = {
    version: async () => ({ hash: 'abc1234', date: '2026-09-30', subject: 'hourly pay', text: 'abc1234 · 2026-09-30' }),
    check: async () => (applied ? { ok: true, behind: false, local: 'def5678' } : { ok: true, behind: true, local: 'abc1234', remote: 'def5678', changes: ['def5678 hourly pay'] }),
    apply: async () => { applied++; return { ok: true, updated: true, from: 'abc1234', to: 'def5678', deps: false }; },
  };
  h.bot.deps.restart = () => { restarted++; };
  await h.text(OWNER, B.settings);
  assert.match(h.lastText(OWNER), /Версія: abc1234 · 2026-09-30 — hourly pay/);
  await h.cb(OWNER, 'st:update');
  await new Promise((r) => setTimeout(r, 900));
  assert.strictEqual(restarted, 1);
  await h.text(OWNER, '/version');
  assert.match(h.lastText(OWNER), /Версія: abc1234/);
});

test('fines: button → employee → amount → reason → confirm; employee notified; history per employee; counted in salary', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null);
  const yu = E.byId(h.db, 1);
  S.start(h.db, yu, new Date(Date.now() - 300 * 60000)); S.end(h.db, yu, new Date(Date.now() - 60000)); // ≈ 5 год
  await h.text(OWNER, B.fine);
  assert.match(h.lastText(OWNER), /⛔ Штраф — кому\?/);
  assert.match(h.kbTexts(h.last(OWNER)), /led:emp:1[\s\S]*led:emp:2[\s\S]*led:emp:3[\s\S]*led:emp:4/);
  await h.cb(OWNER, 'led:emp:1');
  assert.match(h.lastText(OWNER), /Штраф для <b>Юлія<\/b>/);
  await h.text(OWNER, '200');
  assert.match(h.lastText(OWNER), /Причина штрафу/);
  await h.text(OWNER, 'запізнення на 20 хв');
  assert.match(h.lastText(OWNER), /⛔ Штраф: <b>200 грн<\/b> — <b>Юлія<\/b>\nКоментар: запізнення на 20 хв/);
  const nonce = h.kbTexts(h.last(OWNER)).match(/led:ok:([0-9a-f]+)/)[1];
  await h.cb(OWNER, `led:ok:${nonce}`);
  await h.cb(OWNER, `led:ok:${nonce}`); // подвійний тап
  assert.strictEqual(h.db.prepare("SELECT COUNT(*) c FROM ledger WHERE type = 'fine'").get().c, 1);
  assert.match(h.lastText(OWNER), /✅ Штраф <b>200 грн<\/b> для <b>Юлія<\/b> записано\.\nКоментар: запізнення на 20 хв\nЗалишок до виплати: <b>\d+(,\d\d)? грн<\/b>/);
  assert.match(h.lastText(GROUP), /⛔ Штраф 200 грн — Юлія \(запізнення на 20 хв\)/);
  assert.match(h.lastText(YU), /⛔ Вам нараховано штраф: <b>200 грн<\/b>\nПричина: запізнення на 20 хв/);
  // штраф без коментаря + ручний бонус
  await h.text(OWNER, B.fine); await h.cb(OWNER, 'led:emp:1'); await h.text(OWNER, '50'); await h.text(OWNER, B.skip);
  await h.cb(OWNER, `led:ok:${h.kbTexts(h.last(OWNER)).match(/led:ok:([0-9a-f]+)/)[1]}`);
  await h.text(OWNER, B.bonus); await h.cb(OWNER, 'led:emp:1'); await h.text(OWNER, '300'); await h.text(OWNER, 'за суботу');
  await h.cb(OWNER, `led:ok:${h.kbTexts(h.last(OWNER)).match(/led:ok:([0-9a-f]+)/)[1]}`);
  assert.match(h.lastText(YU), /🎁 Вам нараховано бонус: <b>300 грн<\/b>\nКоментар: за суботу/);
  const s = P.summary(h.db, yu, T.parts().month);
  assert.deepStrictEqual([s.fines, s.bonuses, s.earned, s.balance], [250, 300, P.round2(s.accrued + 50), P.round2(s.accrued + 50)]);
  // зарплата працівника: штрафи й бонуси видно
  await h.text(YU, B.salary);
  const sal = h.sent(YU)[h.sent(YU).length - 2].text;
  assert.match(sal, /Сьогодні: \d год \d\d хв · \d+(,\d\d)? грн \+ бонус 300 грн − штраф 250 грн = <b>/);
  assert.match(sal, /Бонуси: \+300 грн\nШтрафи: −250 грн\nНараховано за місяць: <b>/);
  // історія штрафів по працівнику (з картки працівника)
  await h.text(OWNER, B.employees); await h.cb(OWNER, 'em:v:1');
  assert.match(h.kbTexts(h.last(OWNER)), /op:l:fine:1[\s\S]*op:l:all:1/);
  await h.cb(OWNER, 'op:l:fine:1');
  const t = h.lastText(OWNER);
  assert.match(t, /Штраф: історія<\/b> — Юлія\n⛔ \d\d\.\d\d\.\d{4} · штраф 50 грн\n⛔ \d\d\.\d\d\.\d{4} · штраф 200 грн · запізнення на 20 хв\n\nРазом у списку: <b>250 грн<\/b>/);
  // усі операції всіх
  await h.text(OWNER, B.ops);
  assert.match(h.kbTexts(h.last(OWNER)), /op:l:all:0[\s\S]*op:l:all:1[\s\S]*op:l:fine:0/);
  await h.cb(OWNER, 'op:l:all:0');
  assert.match(h.lastText(OWNER), /Операції<\/b> — усі працівники\n🎁 \d\d\.\d\d\.\d{4} · Юлія · бонус 300 грн · за суботу\n⛔[\s\S]*⛔/);
  // працівник: не може штрафувати, бачить лише свої операції
  E.link(h.db, 2, IR, null);
  await h.text(IR, B.fine);
  assert.match(h.lastText(IR), /Оберіть дію/);
  await h.cb(IR, 'my:ops');
  assert.match(h.lastText(IR), /Мої операції<\/b>\n— операцій ще немає/);
  await h.cb(YU, 'my:ops');
  assert.match(h.lastText(YU), /Мої операції<\/b>\n🎁[\s\S]*⛔[\s\S]*⛔/);
});

test('revenue: asked after the cash report, bonuses computed by the owner\'s rules, history day / week / month', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null); E.link(h.db, 2, IR, null);
  const d = T.parts().date;
  S.start(h.db, E.byId(h.db, 1), at(d, '00:05')); S.end(h.db, E.byId(h.db, 1), at(d, '00:35'));
  S.start(h.db, E.byId(h.db, 2), at(d, '00:05')); S.end(h.db, E.byId(h.db, 2), at(d, '00:35'));
  // власник задає умови кнопками: від 10 000 → 200 грн, від 20 000 → 2 %
  await h.text(OWNER, B.revenue);
  assert.match(h.lastText(OWNER), /Виручка<\/b>\nСьогодні \(\d\d\.\d\d\): ⚠️ не внесено/);
  assert.match(h.kbTexts(h.last(OWNER)), /rev:set:today[\s\S]*rev:date[\s\S]*rev:rules/);
  await h.cb(OWNER, 'rev:rules');
  assert.match(h.lastText(OWNER), /Умов ще немає — бонуси не нараховуються/);
  await h.cb(OWNER, 'br:add'); await h.text(OWNER, '10 000');
  assert.match(h.kbTexts(h.last(OWNER)), /br:unit:uah[\s\S]*br:unit:pct/);
  await h.cb(OWNER, 'br:unit:uah'); await h.text(OWNER, '200');
  await h.cb(OWNER, 'br:add'); await h.text(OWNER, '20000'); await h.cb(OWNER, 'br:unit:pct'); await h.text(OWNER, '2');
  assert.match(h.lastText(OWNER), /1\. від 10 000 грн → 200 грн\n2\. від 20 000 грн → 2 % виручки\nРозподіл: кожному, хто працював цього дня/);
  assert.match(h.kbTexts(h.last(OWNER)), /br:del:0[\s\S]*br:del:1[\s\S]*br:split/);
  // адміністратор (не власник) і працівник умов не змінюють
  E.setRole(h.db, 2, 'admin', null);
  await h.cb(IR, 'br:split'); await h.cb(IR, 'br:del:0'); await h.cb(YU, 'br:del:0');
  assert.deepStrictEqual([V.rules(h.db).split, V.rules(h.db).tiers.length], ['each', 2]);
  assert.ok(h.answers().some((t) => /лише власник/.test(t)));
  E.setRole(h.db, 2, 'employee', null);
  // працівниця: звіт каси → бот питає виручку → вводить
  await h.text(YU, B.cash);
  await h.photo(YU);
  assert.match(h.lastText(YU), /вкажіть <b>денну виручку<\/b>/);
  await h.photo(YU); // друге фото каси не ламає діалог
  assert.deepStrictEqual(R.recent(h.db, 5).map((r) => r.category), ['cash', 'cash']);
  await h.text(YU, 'дванадцять');
  assert.match(h.lastText(YU), /цілим числом/);
  await h.text(YU, '12 500');
  assert.strictEqual(V.get(h.db, d).amount, 12500);
  assert.match(h.lastText(YU), /Виручку за \d\d\.\d\d\.\d{4} записано: <b>12 500 грн<\/b>\.\n🎁 Ваш бонус за день: <b>200 грн<\/b>/);
  assert.doesNotMatch(h.lastText(YU), /Юліанна/); // чужих бонусів працівник не бачить
  assert.match(h.lastText(OWNER), /📈 Виручка за \d\d\.\d\d\.\d{4}: <b>12 500 грн<\/b> · Юлія\nБонуси: \n• Юлія — 200 грн\n• Юліанна — 200 грн/);
  assert.match(h.lastText(GROUP), /📈 Виручка/);
  // власник виправляє виручку → бонуси перераховано (2 % від 25 000 = 500)
  await h.text(OWNER, B.revenue);
  assert.match(h.lastText(OWNER), /Сьогодні \(\d\d\.\d\d\): <b>12 500 грн<\/b>[\s\S]*Бонуси працівникам за місяць: 400 грн[\s\S]*— 12 500 грн · бонуси 400 грн/);
  await h.cb(OWNER, 'rev:set:today'); await h.text(OWNER, '25000');
  assert.match(h.lastText(OWNER), /Виручка за <b>\d\d\.\d\d\.\d{4}<\/b>: <b>25 000 грн<\/b> \(було 12 500 грн\)\n\n<b>Бонуси за день:<\/b>\n• Юлія — 500 грн\n• Юліанна — 500 грн/);
  assert.strictEqual(P.ops(h.db, { type: 'bonus' }).length, 2);
  // інша дата
  await h.cb(OWNER, 'rev:date'); await h.text(OWNER, '01.01.2030');
  assert.match(h.lastText(OWNER), /ще не настала/);
  const y = T.addDays(d, -1);
  await h.text(OWNER, T.uaDate(y)); await h.text(OWNER, '8000');
  assert.strictEqual(V.get(h.db, y).amount, 8000);
  assert.match(h.lastText(OWNER), /Бонуси за день:<\/b>\nніхто не мав зміни цього дня/);
  // «Пропустити» після звіту каси нічого не змінює
  await h.text(IR, B.cash); await h.photo(IR);
  assert.match(h.lastText(IR), /вже внесена: <b>25 000 грн<\/b>/);
  await h.text(IR, B.skip);
  assert.strictEqual(V.get(h.db, d).amount, 25000);
  // розподіл «порівну» і видалення умови
  await h.cb(OWNER, 'br:split');
  assert.strictEqual(V.rules(h.db).split, 'shared');
  await h.cb(OWNER, 'br:del:1');
  assert.deepStrictEqual(V.rules(h.db).tiers.map((t) => t.from), [10000]);
  await h.text(OWNER, B.settings);
  assert.match(h.lastText(OWNER), /Умови бонусів: 1/);
});

test('editing: the owner fixes amount and comment or deletes a record; admins and employees cannot', async () => {
  const h = await harness();
  E.link(h.db, 1, YU, null); E.link(h.db, 2, IR, null); E.setRole(h.db, 2, 'admin', null);
  const own = E.owner(h.db).id; const d = T.parts().date;
  const f = P.addLedger(h.db, { emp_id: 1, type: 'fine', amount: 500, comment: 'помилка', admin_id: own, idem_key: 'f', ref_date: d });
  const a = P.addLedger(h.db, { emp_id: 1, type: 'advance', amount: 1000, admin_id: own, idem_key: 'a', ref_date: d });
  await h.cb(OWNER, 'op:l:all:1');
  assert.match(h.kbTexts(h.last(OWNER)), new RegExp(`op:v:${a.id}[\\s\\S]*op:v:${f.id}`));
  assert.match(h.lastText(OWNER), /Щоб виправити запис — натисніть його кнопку нижче/);
  await h.cb(OWNER, `op:v:${f.id}`);
  assert.match(h.lastText(OWNER), /Запис #1<\/b>\n⛔ \d\d\.\d\d\.\d{4} · Юлія · штраф 500 грн · помилка\nДодав\(ла\): Власник/);
  assert.match(h.kbTexts(h.last(OWNER)), /op:a:1[\s\S]*op:c:1[\s\S]*op:d:1/);
  await h.cb(OWNER, `op:a:${f.id}`); await h.text(OWNER, 'abc');
  assert.match(h.lastText(OWNER), /ціле число/);
  await h.text(OWNER, '50');
  assert.match(h.lastText(OWNER), /Запис #1 виправлено:\n⛔ \d\d\.\d\d\.\d{4} · Юлія · штраф 50 грн · помилка · виправлено\nЗалишок Юлія: <b>-1 050 грн<\/b>/);
  assert.match(h.lastText(GROUP), /виправив\(ла\) запис #1\nбуло: ⛔ [^\n]*штраф 500 грн[^\n]*\nстало: ⛔ [^\n]*штраф 50 грн/);
  await h.cb(OWNER, `op:c:${f.id}`); await h.text(OWNER, 'запізнення');
  assert.strictEqual(P.getLedger(h.db, f.id).comment, 'запізнення');
  await h.cb(OWNER, `op:d:${a.id}`);
  assert.match(h.kbTexts(h.last(OWNER)), /op:dok:2/);
  await h.cb(OWNER, `op:dok:${a.id}`);
  assert.match(h.lastText(OWNER), /🗑 Видалено: ➕ [^\n]*аванс 1 000 грн\nЗалишок Юлія: <b>-50 грн<\/b>/);
  await h.cb(OWNER, `op:dok:${a.id}`); // повторний тап
  assert.ok(h.answers().some((t) => /Запис не знайдено/.test(t)));
  assert.strictEqual(P.ops(h.db, { empId: 1 }).length, 1);
  // адміністратор бачить список без кнопок виправлення і не може редагувати
  await h.cb(IR, 'op:l:all:1');
  assert.doesNotMatch(h.kbTexts(h.last(IR)), /op:v:/);
  await h.cb(IR, `op:a:${f.id}`); await h.cb(IR, `op:dok:${f.id}`);
  assert.strictEqual(P.getLedger(h.db, f.id).amount, 50);
  assert.ok(h.answers().some((t) => /лише власник/.test(t)));
  // працівник взагалі не має доступу
  const n = h.sent(YU).length;
  await h.cb(YU, `op:v:${f.id}`); await h.cb(YU, `op:dok:${f.id}`);
  assert.strictEqual(h.sent(YU).length, n);
  assert.strictEqual(P.getLedger(h.db, f.id).deleted_at, null);
});

test('staff management: rename, remove from the list, delete forever, co-owner has owner rights but events go to the owner', async () => {
  const h = await harness();
  const MAX = 947529523;
  E.link(h.db, 1, YU, null);
  const mx = E.add(h.db, { name: 'Максим', pay_type: 'none', rate: 0, gender: 'm', role: 'admin' }, null);
  E.link(h.db, mx.id, MAX, null);
  S.start(h.db, E.byId(h.db, 1), new Date(Date.now() - 3600000)); S.end(h.db, E.byId(h.db, 1), new Date(Date.now() - 60000));
  // адміністратор не може перейменувати, видалити чи змінити ставку
  await h.cb(MAX, 'em:v:1');
  assert.doesNotMatch(h.kbTexts(h.last(MAX)), /em:name|em:del|em:full/);
  await h.cb(MAX, 'em:name:1'); await h.cb(MAX, 'em:delok:4'); await h.cb(MAX, 'em:rate:1');
  assert.strictEqual(E.byId(h.db, 4).name, 'Софія');
  // власник дає повні права
  await h.cb(OWNER, `em:v:${mx.id}`);
  assert.match(h.kbTexts(h.last(OWNER)), new RegExp(`em:name:${mx.id}[\\s\\S]*em:act:${mx.id}[\\s\\S]*em:adm:${mx.id}[\\s\\S]*em:full:${mx.id}`));
  await h.cb(OWNER, `em:full:${mx.id}`);
  assert.strictEqual(E.byId(h.db, mx.id).role, 'coowner');
  assert.match(h.sent(OWNER).map((p) => p.text).join('\n'), /Максим тепер співвласник \(повні права\)/);
  // співвласник: перейменування
  await h.cb(MAX, 'em:v:1');
  assert.match(h.kbTexts(h.last(MAX)), /em:name:1/);
  assert.doesNotMatch(h.kbTexts(h.last(MAX)), /em:del:1|em:full/); // у Юлії є історія; повні права роздає лише власник
  await h.cb(MAX, 'em:name:1'); await h.text(MAX, 'Яна');
  assert.match(h.lastText(MAX), /Працівник «Яна» уже є/);
  await h.text(MAX, 'Юлія Коваль');
  assert.strictEqual(E.byId(h.db, 1).name, 'Юлія Коваль');
  assert.match(h.sent(MAX).map((p) => p.text).join('\n'), /Юлія тепер <b>Юлія Коваль<\/b>/);
  assert.match(h.lastText(OWNER), /Максим перейменував\(ла\) працівника: Юлія → Юлія Коваль/); // власник бачить усе
  // видалення назавжди — лише без історії
  await h.cb(MAX, 'em:del:1');
  assert.match(h.lastText(MAX), /видалити назавжди не можна/);
  await h.cb(MAX, 'em:v:4');
  assert.match(h.kbTexts(h.last(MAX)), /em:del:4/);
  await h.cb(MAX, 'em:del:4'); await h.cb(MAX, 'em:delok:4');
  assert.strictEqual(E.byId(h.db, 4), null);
  assert.match(h.lastText(OWNER), /видалив\(ла\) працівника Софія/);
  // прибрати зі списку й повернути
  await h.cb(MAX, 'em:act:1');
  assert.strictEqual(E.byId(h.db, 1).active, 0);
  assert.match(h.sent(MAX).map((p) => p.text).join('\n'), /прибрано зі списку\. Історія збережена/);
  await h.text(YU, '/start');
  assert.match(h.lastText(YU), /ще не прив'язано/); // прибраний працівник ботом не користується
  await h.cb(MAX, 'em:act:1');
  assert.strictEqual(E.byId(h.db, 1).active, 1);
  // співвласник: ставка, умови бонусів, виправлення записів
  await h.cb(MAX, 'em:rate:1'); await h.text(MAX, '120');
  await h.cb(MAX, `em:rateok:1:${h.kbTexts(h.last(MAX)).match(/em:rateok:1:([0-9a-f]+)/)[1]}`);
  assert.strictEqual(E.byId(h.db, 1).rate, 120);
  await h.cb(MAX, 'br:add'); await h.text(MAX, '5000'); await h.cb(MAX, 'br:unit:uah'); await h.text(MAX, '100');
  assert.strictEqual(V.rules(h.db).tiers.length, 1);
  const f = P.addLedger(h.db, { emp_id: 1, type: 'fine', amount: 300, admin_id: mx.id, idem_key: 'z' });
  await h.cb(MAX, `op:a:${f.id}`); await h.text(MAX, '30');
  assert.strictEqual(P.getLedger(h.db, f.id).amount, 30);
  // але власника співвласник не чіпає, і сам собі права не роздає
  await h.cb(MAX, `em:full:1`); await h.cb(MAX, `em:act:${E.owner(h.db).id}`);
  assert.deepStrictEqual([E.byId(h.db, 1).role, E.owner(h.db).active], ['employee', 1]);
  // сповіщення про події йдуть власнику, не співвласнику
  const n = h.sent(MAX).length;
  await h.text(YU, '🟢 Прийшла');
  assert.strictEqual(h.sent(MAX).length, n);
  assert.match(h.lastText(OWNER), /Юлія Коваль<\/b> прийшла/);
});

test('reception desk account: reports and revenue only; no salaries, no check-in, no admin screens; the owner changes the role', async () => {
  const h = await harness();
  const DESK = 8880001;
  const d = E.add(h.db, { name: 'Рецепція', pay_type: 'none', rate: 0, gender: 'm', role: 'desk' }, null);
  E.link(h.db, d.id, DESK, null);
  E.link(h.db, 1, YU, null);
  P.addLedger(h.db, { emp_id: 1, type: 'advance', amount: 500, admin_id: E.owner(h.db).id, idem_key: 'desk-a1' });
  await h.text(DESK, '/start');
  assert.match(h.kbTexts(h.last(DESK)), /Звіт каси[\s\S]*Фото-звіт[\s\S]*Проблема[\s\S]*Допомога/);
  assert.doesNotMatch(h.kbTexts(h.last(DESK)), /Зарплата|Кабінет|Прийш|Пішов|Аванс|Штраф|Працівники|Операції|Налаштування|ТЕРМІНОВО|статистика/);
  // на комп'ютері зали ще висить стара клавіатура адміністратора: кожна її кнопка лише повертає нове меню
  for (const t of [B.panel, B.payroll, B.ops, B.employees, B.monthly, B.revenue, B.settings, B.advance, B.payout, B.fine, B.bonus, B.shifts, B.reports, B.alarm]) {
    await h.text(DESK, t);
    assert.match(h.lastText(DESK), /Оберіть дію кнопкою нижче/, t);
    assert.doesNotMatch(h.lastText(DESK), /500|Юлія/, t);
  }
  // inline-кнопки зі старих повідомлень нічого не показують
  const n = h.sent(DESK).length; const month = T.parts().month;
  for (const data of [`sal:e:1:${month}`, 'cab:month', 'cab:day', 'op:l:all:0', 'op:l:advance:1', 'em:v:1', 'em:code:1', `mr:${month}`, `mr:x:${month}`, 'sh:w', 'hs:all', 'rev:m', 'rev:rules', 'st:daily', 'st:backup', `em:adm:${d.id}`, `em:desk:${d.id}`]) await h.cb(DESK, data);
  assert.doesNotMatch(h.sent(DESK).slice(n).map((p) => p.text).join('\n'), /500|аванс|Юлія|Яна|Софія|грн/i);
  assert.strictEqual(E.byId(h.db, d.id).role, 'desk');
  // прихід, вихід, статистика, зарплата — лише з особистого телефону
  for (const t of ['🟢 Прийшов', '🔴 Пішов', B.stats, B.salary]) { await h.text(DESK, t); assert.match(h.lastText(DESK), /спільний акаунт рецепції/, t); }
  assert.ok(!S.openShiftOf(h.db, d.id));
  assert.match((await h.text(DESK, '/help'), h.lastText(DESK)), /Спільний акаунт рецепції[\s\S]*PDF, Excel/);
  // звіт каси файлом з комп'ютера + денна виручка
  await h.text(DESK, B.cash); await h.doc(DESK, 'z-report.pdf', 'application/pdf');
  assert.match(h.lastText(DESK), /денну виручку/);
  await h.text(DESK, '18000');
  assert.strictEqual(V.get(h.db, T.parts().date).amount, 18000);
  assert.match(h.sent(OWNER).map((p) => p.text).join('\n'), /Звіт каси #1 від Рецепція/);
  // власник: повернути права адміністратора і знову зробити рецепцією
  await h.cb(OWNER, `em:v:${d.id}`);
  assert.match(h.last(OWNER).text, /Рецепція<\/b> — рецепція \(спільний акаунт, лише звіти\)/);
  assert.match(h.kbTexts(h.last(OWNER)), new RegExp(`Зробити адміном[\\s\\S]*em:desk:${d.id}`));
  await h.cb(OWNER, `em:adm:${d.id}`);
  assert.strictEqual(E.byId(h.db, d.id).role, 'admin');
  await h.cb(OWNER, `em:desk:${d.id}`);
  assert.strictEqual(E.byId(h.db, d.id).role, 'desk');
  // працівниці з зарплатою цю роль дати не можна
  await h.cb(OWNER, 'em:desk:1');
  assert.strictEqual(E.byId(h.db, 1).role, 'employee');
});
