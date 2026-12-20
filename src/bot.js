'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Bot, Keyboard, InlineKeyboard, InputFile } = require('grammy');
const config = require('./config');
const T = require('./time');
const E = require('./employees');
const S = require('./shifts');
const P = require('./payroll');
const R = require('./reports');
const H = require('./help');
const V = require('./revenue');
const { esc } = require('./notify');

const B = {
  stats: '📊 Моя статистика', salary: '💰 Моя зарплата',
  cash: '💵 Звіт каси', photo: '📷 Фото-звіт', problem: '⚠️ Проблема', help: '🆘 Допомога',
  panel: '👑 Кабінет', panelOld: '👑 Панель', working: '🟢 Хто працює', employees: '👥 Працівники', history: '📅 Історія змін', shifts: '📅 Зміни',
  payroll: '💰 Зарплата', advance: '➕ Аванс', payout: '💸 Виплата', fine: '⛔ Штраф', bonus: '🎁 Бонус',
  ops: '📜 Операції', revenue: '📈 Виручка', fixShift: '📝 Виправити зміну',
  reports: '📁 Звіти', monthly: '📊 Місячний звіт', alarm: '🚨 ТЕРМІНОВО', settings: '⚙️ Налаштування',
  menu: '⬅️ Меню', cancel: '❌ Скасувати', skip: '➡️ Пропустити', done: '✅ Готово', noText: '➡️ Без тексту',
};
const came = (e) => `🟢 ${E.came(e)}`;
const left = (e) => `🔴 ${E.left(e)}`;

function employeeKb(e) {
  return new Keyboard().text(came(e)).text(left(e)).row()
    .text(B.stats).text(B.salary).row()
    .text(B.cash).text(B.photo).row()
    .text(B.problem).text(B.help).resized().persistent();
}
function adminKb(e) {
  return new Keyboard()
    .text(came(e)).text(left(e)).row()
    .text(B.panel).text(B.revenue).row()
    .text(B.payroll).text(B.ops).row()
    .text(B.advance).text(B.payout).row()
    .text(B.fine).text(B.bonus).row()
    .text(B.employees).text(B.shifts).row()
    .text(B.reports).text(B.monthly).row()
    .text(B.cash).text(B.problem).row()
    .text(B.help).text(B.alarm).text(B.settings).resized().persistent();
}
/** Спільний акаунт рецепції: тільки звіти, проблема й інструкції. Прихід, вихід і зарплата — з особистого телефону. */
function deskKb() {
  return new Keyboard().text(B.cash).text(B.photo).row()
    .text(B.problem).text(B.help).resized().persistent();
}
const menuKb = (e) => (E.isAdmin(e) ? adminKb(e) : E.isDesk(e) ? deskKb() : employeeKb(e));
const DESK_NOTE = "Це спільний акаунт рецепції. Прихід, вихід, статистика й зарплата — лише з особистого телефону кожного працівника.";
const cancelKb = () => new Keyboard().text(B.cancel).resized();
const skipKb = () => new Keyboard().text(B.skip).text(B.cancel).resized();
const doneKb = () => new Keyboard().text(B.done).text(B.cancel).resized();

const money = T.money;
const chunk = (text, n = 3800) => { const out = []; let cur = ''; for (const line of text.split('\n')) { if ((cur + line).length > n) { out.push(cur); cur = ''; } cur += (cur ? '\n' : '') + line; } if (cur) out.push(cur); return out; };
const LED_BTN = { [B.advance]: 'advance', [B.payout]: 'payout', [B.fine]: 'fine', [B.bonus]: 'bonus' };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const num = (text) => Number(String(text).replace(/\s/g, '').replace(',', '.'));

function createBot({ token = 'test', db, deps = {}, botInfo, download }) {
  const bot = new Bot(token, botInfo ? { botInfo } : undefined);
  // notify / scheduler потребують bot.api, тому підставляються після створення бота (deps)
  const lazy = (k) => new Proxy({}, { get: (_, m) => deps[k][m] });
  const notify = lazy('notify'); const scheduler = lazy('scheduler');
  bot.deps = deps;
  const flows = new Map(); // telegram_id → {name, step, data}
  const flow = (id) => flows.get(id);
  const setFlow = (id, f) => flows.set(id, { data: {}, ...f });
  const clearFlow = (id) => flows.delete(id);

  const dl = download || (async (fileId, dest) => {
    const f = await bot.api.getFile(fileId);
    if (!f.file_path) return null;
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${f.file_path}`);
    if (!res.ok) return null;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    return dest;
  });

  async function say(ctx, text, kb) {
    const parts = chunk(text);
    let last;
    for (let i = 0; i < parts.length; i++) {
      const extra = { parse_mode: 'HTML' };
      if (kb && i === parts.length - 1) extra.reply_markup = kb;
      last = await ctx.reply(parts[i], extra);
    }
    return last;
  }
  const menu = (ctx, text = 'Головне меню') => say(ctx, text, menuKb(ctx.emp));
  const dropButtons = async (ctx) => { try { await ctx.editMessageReplyMarkup({ reply_markup: undefined }); } catch (_) { /* повідомлення могло бути змінене */ } };
  const nonce = () => crypto.randomBytes(4).toString('hex');
  const now = () => new Date();

  // ---------- хто пише ----------
  bot.use(async (ctx, next) => {
    ctx.emp = ctx.from ? E.byTelegram(db, ctx.from.id) : null;
    ctx.isPrivate = !!ctx.chat && ctx.chat.type === 'private';
    ctx.isAdmin = E.isAdmin(ctx.emp);
    await next();
  });

  // ---------- команди, що працюють усюди ----------
  bot.command(['chatid', 'id'], async (ctx) => {
    const lines = [`Ваш Telegram ID: <code>${ctx.from.id}</code>`];
    if (!ctx.isPrivate) lines.push(`ID цього чату: <code>${ctx.chat.id}</code>`);
    const kb = !ctx.isPrivate && ctx.isAdmin ? new InlineKeyboard().text('✅ Зробити цю групу адмін-чатом', `st:group:${ctx.chat.id}`) : undefined;
    await ctx.reply(lines.join('\n'), { parse_mode: 'HTML', reply_markup: kb });
  });
  bot.command(['update', 'version'], async (ctx) => {
    if (!ctx.emp || !ctx.isAdmin) return;
    if (ctx.message.text.startsWith('/version')) { const v = deps.updater ? await deps.updater.version() : { text: 'dev' }; return ctx.reply(`Версія: ${v.text}`); }
    return doUpdate(ctx);
  });
  bot.command('start', async (ctx) => {
    if (!ctx.isPrivate) return;
    const code = (ctx.match || '').trim();
    if (!ctx.emp && /^\d{6}$/.test(code)) return redeem(ctx, code);
    if (!ctx.emp) return notLinked(ctx);
    clearFlow(ctx.from.id);
    await menu(ctx, `Вітаю, ${esc(ctx.emp.name)}! Оберіть дію кнопкою нижче.`);
  });
  bot.command(['menu', 'help'], async (ctx) => {
    if (!ctx.isPrivate) return;
    if (!ctx.emp) return notLinked(ctx);
    clearFlow(ctx.from.id);
    await menu(ctx, helpText(ctx.emp));
  });

  function helpText(e) {
    const base = `<b>Як користуватись</b>\n${came(e)} — відмітити прихід. ${left(e)} — закрити зміну; зарплата рахується до хвилини. Якщо забули — бот закриє зміну сам о ${config.autoCloseTime}.\n${B.stats} — ваші години за місяць.\n${B.salary} — години, бонуси, штрафи, аванси, виплати, залишок: за день, тиждень і місяць.\n${B.cash} — сфотографуйте касу / звіт, надішліть і вкажіть денну виручку. ${B.photo} — будь-який фото-звіт для власника.\n${B.problem} — щось зламалось або сталось: опис + фото/відео, власник отримує одразу.\n${B.help} — інструкції по Level Nine та Instasport.`;
    if (E.isDesk(e)) return `<b>Спільний акаунт рецепції</b>\n${B.cash} — надішліть фото каси або файл звіту (PDF, Excel) і вкажіть денну виручку. ${B.photo} — будь-який фото-звіт для власника.\n${B.problem} — щось зламалось або сталось: опис + фото/відео, власник отримує одразу.\n${B.help} — інструкції по Level Nine та Instasport.\n\n${DESK_NOTE}`;
    if (!E.isAdmin(e)) return base;
    return base + `\n\n<b>Керівник</b>\n${B.panel} — усі працівники: години, нараховано, бонуси, штрафи, аванси, витрати на персонал — за день, тиждень, місяць.\n${B.revenue} — внести денну виручку, історія за день / тиждень / місяць, умови бонусів.\n${B.payroll} — по працівнику. ${B.ops} — усі штрафи, аванси, виплати й бонуси; власник може виправити або видалити запис.\n${B.advance} · ${B.payout} · ${B.fine} · ${B.bonus} — кому → сума → коментар → підтвердити.\n${B.employees} — ставки, прив'язка Telegram. ${B.shifts} — хто працює, історія, виправити зміну.\n${B.reports} — звіти каси, фото-звіти, проблеми. ${B.monthly} — підсумки місяця, Excel.\n${B.alarm} — негайне повідомлення власнику та в адмін-групу.\n${B.help} → ➕ додати інструкцію (текст + фото).`;
  }

  async function notLinked(ctx) {
    await ctx.reply(`Ваш Telegram ID: <code>${ctx.from.id}</code>\n\nЦей акаунт ще не прив'язано до працівника. Попросіть адміністратора надіслати вам 6-значний код і введіть його сюди.`, { parse_mode: 'HTML' });
  }
  async function redeem(ctx, code) {
    const r = E.redeemCode(db, code, ctx.from.id);
    if (!r.ok) return ctx.reply(`❌ ${r.reason}.`);
    ctx.emp = r.emp;
    await menu(ctx, `✅ Готово! Ви — <b>${esc(r.emp.name)}</b>. Оберіть дію кнопкою нижче.`);
    await notify.event(`🔗 ${esc(r.emp.name)} прив'язав(ла) Telegram (ID ${ctx.from.id})`, { actorTgId: ctx.from.id });
  }

  // ---------- inline-кнопки ----------
  bot.on('callback_query:data', async (ctx) => {
    const d = ctx.callbackQuery.data.split(':');
    try {
      if (!ctx.emp) { await ctx.answerCallbackQuery({ text: 'Спершу прив\'яжіть акаунт' }); return; }
      const handled = await onCallback(ctx, d);
      if (handled !== 'answered') await ctx.answerCallbackQuery().catch(() => {});
    } catch (e) {
      console.error('callback', ctx.callbackQuery.data, e);
      await ctx.answerCallbackQuery({ text: 'Помилка. Спробуйте ще раз.' }).catch(() => {});
    }
  });

  async function onCallback(ctx, d) {
    const uid = ctx.from.id; const f = flow(uid); const admin = ctx.isAdmin;
    const [k, a, b, c] = d;

    if (k === 'st' && a === 'group') {
      if (!admin) return;
      db.setting('admin_chat_id', b); db.audit(ctx.emp.id, 'settings.group', { chat: b });
      await dropButtons(ctx);
      await ctx.reply('✅ Ця група тепер адмін-чат: сюди йтимуть приходи, звіти, підсумки, проблеми й тривоги.');
      return;
    }

    // --- аванс / виплата ---
    if (k === 'led') {
      if (!admin) return;
      if (a === 'emp') {
        if (!f || f.name !== 'ledger' || f.step !== 'emp') { await ctx.answerCallbackQuery({ text: 'Почніть операцію заново з меню' }); return 'answered'; }
        const emp = E.byId(db, +b); if (!emp) return;
        f.data.emp = emp; f.step = 'amount';
        await dropButtons(ctx);
        await say(ctx, `${cap(P.TYPES[f.type].label)} для <b>${esc(emp.name)}</b>.\nВведіть суму в гривнях (ціле число):`, cancelKb());
        return;
      }
      if (a === 'ok') {
        if (!f || f.name !== 'ledger' || f.step !== 'confirm' || f.data.nonce !== b) { await ctx.answerCallbackQuery({ text: 'Операцію вже виконано або скасовано', show_alert: true }); await dropButtons(ctx); return 'answered'; }
        clearFlow(uid);
        await dropButtons(ctx);
        const r = P.addLedger(db, { emp_id: f.data.emp.id, type: f.type, amount: f.data.amount, comment: f.data.comment, admin_id: ctx.emp.id, idem_key: `led:${uid}:${b}` });
        if (!r.ok) return menu(ctx, `❌ ${r.reason}`);
        const ty = P.TYPES[f.type];
        const s = P.summary(db, f.data.emp, T.parts().month);
        await menu(ctx, `✅ ${ty.acc} <b>${money(f.data.amount)}</b> для <b>${esc(f.data.emp.name)}</b> записано.${f.data.comment ? `\nКоментар: ${esc(f.data.comment)}` : ''}\nЗалишок до виплати: <b>${money(s.balance)}</b>`);
        await notify.event(`${ty.icon} ${cap(ty.label)} ${money(f.data.amount)} — ${esc(f.data.emp.name)}${f.data.comment ? ` (${esc(f.data.comment)})` : ''}\nДодав(ла): ${esc(ctx.emp.name)}`, { actorTgId: uid });
        // працівник одразу дізнається про штраф або бонус
        const tg = f.data.emp.telegram_id;
        if (tg && tg !== uid && (f.type === 'fine' || f.type === 'bonus')) {
          await notify.send(tg, `${ty.icon} Вам нараховано ${ty.label}: <b>${money(f.data.amount)}</b>${f.data.comment ? `\n${f.type === 'fine' ? 'Причина' : 'Коментар'}: ${esc(f.data.comment)}` : ''}`);
        }
        return;
      }
      if (a === 'no') { clearFlow(uid); await dropButtons(ctx); await menu(ctx, 'Скасовано.'); return; }
    }

    // --- тривога ---
    if (k === 'al') {
      if (!admin) return;
      if (a === 'yes') {
        if (!f || f.name !== 'alarm') { await ctx.answerCallbackQuery({ text: 'Почніть заново з меню' }); return 'answered'; }
        f.step = 'text'; await dropButtons(ctx);
        await say(ctx, 'Коротке повідомлення (що сталося), або натисніть «Без тексту»:', new Keyboard().text(B.noText).text(B.cancel).resized());
        return;
      }
      if (a === 'no') { clearFlow(uid); await dropButtons(ctx); await menu(ctx, 'Тривогу скасовано.'); return; }
    }

    // --- звіти ---
    if (k === 'rp') {
      const rep = R.byId(db, +b);
      if (!rep) { await ctx.answerCallbackQuery({ text: 'Звіт не знайдено' }); return 'answered'; }
      if (a === 'cm') {
        if (rep.telegram_id !== uid && !admin) return;
        setFlow(uid, { name: 'rpcomment', data: { id: rep.id } });
        await say(ctx, `Коментар до #${rep.id}:`, cancelKb());
        return;
      }
      if (a === 'cat') {
        if (rep.telegram_id !== uid && !admin) return;
        const cat = c; if (!R.CAT[cat]) return;
        db.prepare('UPDATE reports SET category = ? WHERE id = ?').run(cat, rep.id);
        await dropButtons(ctx);
        await say(ctx, `✅ #${rep.id} тепер — ${R.CAT[cat]}.`);
        if (cat === 'problem') await notify.event(`🚨 <b>Проблема #${rep.id}</b> від ${esc(rep.author)} · ${T.uaDateTime(rep.created_at)}${rep.comment ? `\n${esc(rep.comment)}` : ''}`, { actorTgId: uid });
        return;
      }
      if (a === 'done') {
        if (!admin) return;
        R.setStatus(db, rep.id, rep.status === 'done' ? 'new' : 'done');
        await dropButtons(ctx);
        await say(ctx, rep.status === 'done' ? `↩️ Проблему #${rep.id} знову відкрито.` : `✅ Проблему #${rep.id} позначено вирішеною.`);
        return;
      }
    }
    if (k === 'rv') {
      if (!admin) return;
      const cat = c === 'all' ? null : c || null;
      if (a === 'today') return listReports(ctx, R.onDate(db, T.parts().date, cat), `За сьогодні (${T.uaDate(T.parts().date)})`);
      if (a === 'recent') return listReports(ctx, R.recent(db, 10, cat), 'Останні 10');
      if (a === 'problems') return listReports(ctx, R.openProblems(db), 'Відкриті проблеми');
      if (a === 'date') { setFlow(uid, { name: 'rvdate', data: { cat } }); await say(ctx, 'Введіть дату у форматі ДД.ММ.РРРР:', cancelKb()); return; }
    }

    // --- виправити зміну ---
    if (k === 'fx') {
      if (!admin) return;
      if (a === 'emp') {
        const emp = E.byId(db, +b); if (!emp) return;
        const rows = S.recent(db, 7, emp.id);
        const kb = new InlineKeyboard();
        for (const s of rows) kb.text(`${S.line(s)}`.slice(0, 60), `fx:s:${s.id}`).row();
        kb.text('➕ Додати зміну вручну', `fx:new:${emp.id}`);
        await dropButtons(ctx);
        await say(ctx, `<b>${esc(emp.name)}</b> — останні зміни. Оберіть:`, kb);
        return;
      }
      if (a === 's') return showShift(ctx, +b);
      if (a === 'st' || a === 'en') {
        const s = S.byId(db, +b); if (!s) return;
        setFlow(uid, { name: 'fxtime', data: { id: s.id, which: a } });
        await say(ctx, `${a === 'st' ? 'Новий час початку' : 'Новий час кінця'} для зміни ${esc(S.line(s))} (${esc(s.name)}).\nВведіть ГГ:ХХ (та сама дата ${T.uaDate(s.date)}) або ДД.ММ.РРРР ГГ:ХХ:`, cancelKb());
        return;
      }
      if (a === 'now') {
        const r = S.edit(db, +b, { ended_at: T.iso(now()), note: 'закрито адміністратором' }, ctx.emp.id);
        await dropButtons(ctx);
        if (!r.ok) return say(ctx, `❌ ${r.reason}`);
        rebonus(r.shift.date);
        await say(ctx, `✅ Зміну закрито: ${esc(S.line(r.shift))}`);
        await notify.event(`📝 ${esc(ctx.emp.name)} закрив(ла) зміну ${esc(r.shift.name)}: ${esc(S.line(r.shift))}`, { actorTgId: uid });
        return;
      }
      if (a === 'del') {
        const s = S.byId(db, +b); if (!s) return;
        await say(ctx, `Видалити зміну ${esc(s.name)} ${esc(S.line(s))}? Це вплине на зарплату.`, new InlineKeyboard().text('🗑 Так, видалити', `fx:delok:${s.id}`).text('❌ Ні', 'fx:cancel'));
        return;
      }
      if (a === 'delok') {
        const r = S.remove(db, +b, ctx.emp.id);
        await dropButtons(ctx);
        if (!r.ok) return say(ctx, `❌ ${r.reason}`);
        rebonus(r.shift.date);
        await say(ctx, `🗑 Зміну видалено: ${esc(r.shift.name)} ${esc(S.line(r.shift))}`);
        await notify.event(`📝 ${esc(ctx.emp.name)} видалив(ла) зміну ${esc(r.shift.name)}: ${esc(S.line(r.shift))}`, { actorTgId: uid });
        return;
      }
      if (a === 'cancel') { await dropButtons(ctx); return; }
      if (a === 'new') {
        setFlow(uid, { name: 'fxnew', step: 'date', data: { empId: +b } });
        await say(ctx, 'Дата зміни (ДД.ММ.РРРР):', cancelKb());
        return;
      }
    }

    // --- працівники ---
    if (k === 'em') {
      if (!admin) return;
      if (a === 'v') return showEmployee(ctx, +b);
      if (a === 'add') { setFlow(uid, { name: 'emadd', step: 'name' }); await say(ctx, "Ім'я нового працівника:", cancelKb()); return; }
      if (a === 'pt') {
        if (!f || f.name !== 'emadd') return;
        f.data.pay_type = b; await dropButtons(ctx);
        if (b === 'none') { f.data.rate = 0; f.step = 'g'; await say(ctx, 'Як підписати кнопки?', new InlineKeyboard().text('Прийшла / Пішла', 'em:g:f').text('Прийшов / Пішов', 'em:g:m')); return; }
        f.step = 'rate';
        await say(ctx, b === 'hourly' ? 'Ставка за годину, грн:' : b === 'daily' ? 'Ставка за робочий день, грн:' : 'Ставка за місяць, грн:', cancelKb());
        return;
      }
      if (a === 'g') {
        if (!f || f.name !== 'emadd') return;
        clearFlow(uid); await dropButtons(ctx);
        const emp = E.add(db, { name: f.data.name, pay_type: f.data.pay_type, rate: f.data.rate, gender: b }, ctx.emp.id);
        await say(ctx, `✅ Додано <b>${esc(emp.name)}</b> — ${E.payText(emp)}.`);
        return showEmployee(ctx, emp.id);
      }
      const emp = E.byId(db, +b); if (!emp) return;
      if (a === 'code') {
        const code = E.makeLinkCode(db, emp.id);
        const link = `https://t.me/${botInfo ? botInfo.username : bot.botInfo.username}?start=${code}`;
        await say(ctx, `🔗 Прив'язка для <b>${esc(emp.name)}</b>\nПерешліть працівнику повідомлення нижче. Він натискає посилання, потім <b>Start</b> — і акаунт прив'язано. Посилання одноразове: спрацює для першого, хто його відкриє.\n\nЗапасний спосіб: відкрити бота і надіслати код <code>${code}</code>.`);
        await say(ctx, `Привіт! Це бот обліку LEVEL NINE GYM.\nНатисни посилання і потім кнопку Start — бот одразу тебе підключить:\n${link}`);
        return;
      }
      if (a === 'name') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Перейменувати може лише власник' }); return 'answered'; }
        setFlow(uid, { name: 'emname', data: { id: emp.id } });
        await say(ctx, `Нове ім'я для <b>${esc(emp.name)}</b>:`, cancelKb());
        return;
      }
      if (a === 'del') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Видаляти може лише власник' }); return 'answered'; }
        if (E.hasHistory(db, emp.id)) { await say(ctx, `У <b>${esc(emp.name)}</b> є зміни або операції, тому видалити назавжди не можна — інакше зникне історія зарплати.\nНатисніть «🚫 Прибрати зі списку»: працівник зникне з меню й звітів, а історія збережеться.`); return; }
        await say(ctx, `Видалити <b>${esc(emp.name)}</b> назавжди? Історії в нього немає.`, new InlineKeyboard().text('🗑 Так, видалити', `em:delok:${emp.id}`).text('❌ Ні', 'fx:cancel'));
        return;
      }
      if (a === 'delok') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Видаляти може лише власник' }); return 'answered'; }
        const r = E.remove(db, emp.id, ctx.emp.id);
        await dropButtons(ctx);
        if (!r.ok) return say(ctx, `❌ ${esc(r.reason)}`);
        await say(ctx, `🗑 ${esc(emp.name)} видалено.`);
        await notify.event(`👥 ${esc(ctx.emp.name)} видалив(ла) працівника ${esc(emp.name)}`, { actorTgId: uid });
        return;
      }
      if (a === 'full') {
        if (ctx.emp.role !== 'owner') { await ctx.answerCallbackQuery({ text: 'Повні права дає лише власник' }); return 'answered'; }
        if (emp.role === 'owner') return;
        E.setRole(db, emp.id, emp.role === 'coowner' ? 'admin' : 'coowner', ctx.emp.id);
        await say(ctx, `✅ ${esc(emp.name)} тепер ${E.roleText(E.byId(db, emp.id))}.`);
        return showEmployee(ctx, emp.id);
      }
      if (a === 'tg') { setFlow(uid, { name: 'emtg', data: { id: emp.id } }); await say(ctx, `Введіть Telegram ID для <b>${esc(emp.name)}</b> (працівник бачить свій ID командою /id у боті):`, cancelKb()); return; }
      if (a === 'unlink') { E.unlink(db, emp.id, ctx.emp.id); await say(ctx, `🔓 Прив'язку ${esc(emp.name)} знято.`); return showEmployee(ctx, emp.id); }
      if (a === 'rate') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Ставку змінює лише власник' }); return 'answered'; }
        setFlow(uid, { name: 'emrate', step: 'amount', data: { id: emp.id } });
        await say(ctx, `Нова ставка для <b>${esc(emp.name)}</b> (зараз ${E.payText(emp)}). Введіть число:`, cancelKb());
        return;
      }
      if (a === 'rateok') {
        if (!f || f.name !== 'emrate' || f.step !== 'confirm' || f.data.nonce !== c) { await ctx.answerCallbackQuery({ text: 'Уже виконано або скасовано' }); await dropButtons(ctx); return 'answered'; }
        clearFlow(uid); await dropButtons(ctx);
        E.setRate(db, emp.id, f.data.rate, ctx.emp.id);
        await say(ctx, `✅ Ставку ${esc(emp.name)} змінено: ${E.payText(E.byId(db, emp.id))}.`);
        await notify.event(`⚙️ ${esc(ctx.emp.name)} змінив(ла) ставку ${esc(emp.name)}: ${E.payText(E.byId(db, emp.id))}`, { actorTgId: uid });
        return;
      }
      if (a === 'adm') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Права змінює лише власник' }); return 'answered'; }
        if (emp.role === 'owner') return;
        if (emp.role === 'coowner' && ctx.emp.role !== 'owner') { await ctx.answerCallbackQuery({ text: 'Права співвласника змінює лише власник' }); return 'answered'; }
        E.setRole(db, emp.id, emp.role === 'employee' || emp.role === 'desk' ? 'admin' : 'employee', ctx.emp.id);
        await say(ctx, `✅ ${esc(emp.name)} тепер ${E.roleText(E.byId(db, emp.id))}.`);
        return showEmployee(ctx, emp.id);
      }
      if (a === 'desk') {
        if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Права змінює лише власник' }); return 'answered'; }
        if (emp.role === 'owner' || emp.role === 'coowner' || emp.pay_type !== 'none') return;
        E.setRole(db, emp.id, emp.role === 'desk' ? 'employee' : 'desk', ctx.emp.id);
        await say(ctx, `✅ ${esc(emp.name)} тепер ${E.roleText(E.byId(db, emp.id))}.`);
        return showEmployee(ctx, emp.id);
      }
      if (a === 'act') {
        if (emp.role === 'owner') return;
        E.setActive(db, emp.id, !emp.active, ctx.emp.id);
        await say(ctx, emp.active ? `🚫 ${esc(emp.name)} прибрано зі списку. Історія збережена; повернути можна тут же кнопкою «✅ Повернути».` : `✅ ${esc(emp.name)} знову в списку.`);
        return showEmployee(ctx, emp.id);
      }
    }

    // --- зарплата / історія / місячний звіт ---
    if (k === 'sal') {
      if (!admin) return;
      if (a === 'e') return showSalary(ctx, +b, c || T.parts().month);
      if (a === 'h') return showOps(ctx, { empId: +b });
    }
    // --- мої операції (працівник бачить лише свої) ---
    if (k === 'my') {
      if (a === 'ops') {
        const rows = P.ops(db, { empId: ctx.emp.id, limit: 30 });
        await say(ctx, `<b>Мої операції</b>\n${rows.map((l) => esc(P.ledgerLine(l))).join('\n') || '— операцій ще немає'}`);
      }
      return;
    }
    // --- операції: штрафи, аванси, виплати, бонуси ---
    if (k === 'op') {
      if (!admin) return;
      if (a === 'l') return showOps(ctx, { type: b === 'all' ? null : b, empId: +c || null });
      const owner = E.isOwner(ctx.emp);
      const op = P.getLedger(db, +b);
      if (!op || op.deleted_at) { await ctx.answerCallbackQuery({ text: 'Запис не знайдено' }); return 'answered'; }
      if (a === 'v') return showOp(ctx, op);
      if (!owner) { await ctx.answerCallbackQuery({ text: 'Виправляти записи може лише власник' }); return 'answered'; }
      if (a === 'a') { setFlow(uid, { name: 'opamount', data: { id: op.id } }); await say(ctx, `Нова сума для запису #${op.id} (зараз ${money(op.amount)}):`, cancelKb()); return; }
      if (a === 'c') { setFlow(uid, { name: 'opcomment', data: { id: op.id } }); await say(ctx, `Новий коментар для запису #${op.id}${op.comment ? ` (зараз: ${esc(op.comment)})` : ''}:`, cancelKb()); return; }
      if (a === 'd') { await say(ctx, `Видалити запис?\n${esc(P.ledgerLine(op, { withName: true }))}\nВін перестане враховуватись у зарплаті.`, new InlineKeyboard().text('🗑 Так, видалити', `op:dok:${op.id}`).text('❌ Ні', 'fx:cancel')); return; }
      if (a === 'dok') {
        const r = P.removeLedger(db, op.id, ctx.emp.id);
        await dropButtons(ctx);
        if (!r.ok) return say(ctx, `❌ ${r.reason}`);
        await say(ctx, `🗑 Видалено: ${esc(P.ledgerLine(op, { withName: true }))}\nЗалишок ${esc(op.emp_name)}: <b>${money(P.balanceOf(db, E.byId(db, op.emp_id)).balance)}</b>`);
        await notify.event(`🗑 ${esc(ctx.emp.name)} видалив(ла) запис: ${esc(P.ledgerLine(op, { withName: true }))}`, { actorTgId: uid });
        return;
      }
      return;
    }
    // --- виручка та умови бонусів ---
    if (k === 'rev') {
      if (!admin) return;
      if (a === 'm') return showRevenue(ctx, b || T.parts().month);
      if (a === 'set') { const date = b === 'today' || !b ? T.parts().date : b; setFlow(uid, { name: 'revset', data: { date } }); const cur = V.get(db, date); await say(ctx, `Виручка за <b>${T.uaDate(date)}</b>${cur ? ` (зараз ${money(cur.amount)})` : ''}.\nВведіть суму в гривнях (ціле число):`, cancelKb()); return; }
      if (a === 'date') { setFlow(uid, { name: 'revdate' }); await say(ctx, 'За яку дату? Формат ДД.ММ.РРРР:', cancelKb()); return; }
      if (a === 'rules') return showRules(ctx);
      return;
    }
    if (k === 'br') {
      if (!E.isOwner(ctx.emp)) { await ctx.answerCallbackQuery({ text: 'Умови бонусів змінює лише власник' }); return 'answered'; }
      const r = V.rules(db);
      if (a === 'add') { setFlow(uid, { name: 'ruleadd', step: 'from', data: {} }); await say(ctx, 'Від якої денної виручки діє бонус? Сума в гривнях, наприклад 10000:', cancelKb()); return; }
      if (a === 'unit') {
        if (!f || f.name !== 'ruleadd' || f.step !== 'unit') return;
        f.data.unit = b === 'pct' ? 'pct' : 'uah'; f.step = 'value'; await dropButtons(ctx);
        await say(ctx, f.data.unit === 'pct' ? 'Який відсоток від денної виручки? Наприклад 2 або 1,5:' : 'Сума бонусу в гривнях, наприклад 200:', cancelKb());
        return;
      }
      if (a === 'del') { r.tiers.splice(+b, 1); V.setRules(db, r, ctx.emp.id); await dropButtons(ctx); return showRules(ctx); }
      if (a === 'split') { r.split = r.split === 'shared' ? 'each' : 'shared'; V.setRules(db, r, ctx.emp.id); await dropButtons(ctx); return showRules(ctx); }
      return;
    }
    if (k === 'cab') { if (!admin) return; return showCabinet(ctx, a); }
    if (k === 'sh') {
      if (!admin) return;
      if (a === 'w') return showWorking(ctx);
      if (a === 'fix') return showFixPick(ctx);
      return;
    }
    if (k === 'hs') {
      if (!admin) return;
      const rows = a === 'all' ? S.recent(db, 30) : S.recent(db, 30, +b);
      await say(ctx, `<b>Останні зміни</b>\n${rows.map((s) => `• ${esc(s.name)}: ${esc(S.line(s))}`).join('\n') || '— змін ще немає'}`);
      return;
    }
    if (k === 'mr') {
      if (!admin) return;
      if (a === 'x') {
        const { monthXlsx } = require('./export');
        const fx = monthXlsx(db, b, T.parts().month);
        await ctx.replyWithDocument(new InputFile(fx.buffer, fx.name), { caption: `📥 Звіт за ${T.uaMonth(b)}: підсумок, зміни з годинами, усі операції, виручка, звіти` });
        return;
      }
      return showMonthly(ctx, a);
    }

    // --- допомога ---
    if (k === 'hp') {
      if (a === 'sec') return showSection(ctx, decodeURIComponent(b));
      if (a === 'art') return showArticle(ctx, +b);
      if (a === 'root') return showHelpRoot(ctx);
      if (!admin) return;
      if (a === 'add') { setFlow(uid, { name: 'hpadd', step: 'section', data: { section: b ? decodeURIComponent(b) : null, media: [] } }); if (b) { flow(uid).step = 'title'; await say(ctx, `Розділ: <b>${esc(decodeURIComponent(b))}</b>\nНазва інструкції:`, cancelKb()); } else await say(ctx, 'Розділ (наприклад, Instasport або Level Nine):', new Keyboard().text('Level Nine').text('Instasport').row().text(B.cancel).resized()); return; }
      if (a === 'edit') { setFlow(uid, { name: 'hpedit', data: { id: +b } }); await say(ctx, 'Новий текст інструкції:', cancelKb()); return; }
      if (a === 'media') { setFlow(uid, { name: 'hpmedia', data: { id: +b } }); await say(ctx, 'Надішліть фото або відео (можна кілька), потім «Готово»:', doneKb()); return; }
      if (a === 'del') { await say(ctx, `Видалити інструкцію #${b}?`, new InlineKeyboard().text('🗑 Так', `hp:delok:${b}`).text('❌ Ні', 'fx:cancel')); return; }
      if (a === 'delok') { const art = H.byId(db, +b); H.remove(db, +b, ctx.emp.id); await dropButtons(ctx); await say(ctx, `🗑 Видалено${art ? ': ' + esc(art.title) : ''}.`); return; }
    }

    // --- налаштування ---
    if (k === 'st') {
      if (!admin) return;
      if (a === 'update') return doUpdate(ctx);
      if (a === 'late') {
        const on = db.setting('late_alert') !== '0';
        db.setting('late_alert', on ? '0' : '1');
        await say(ctx, on ? '🔕 Нагадування «не відмітились» вимкнено.' : '🔔 Нагадування «не відмітились» увімкнено: через годину після відкриття залу.');
        return;
      }
      if (a === 'time') { setFlow(uid, { name: 'sttime' }); await say(ctx, `Час щоденного підсумку (зараз ${scheduler.reportTime()}). Введіть ГГ:ХХ:`, cancelKb()); return; }
      if (a === 'backup') { const r = await scheduler.backupNow(); await say(ctx, r.ok ? '💾 Резервну копію надіслано власнику.' : `❌ Не вдалося: ${esc(r.reason || '')}`); return; }
      if (a === 'test') { const r = await notify.toGroup(`📣 Тестове повідомлення від ${esc(ctx.emp.name)}. Адмін-чат працює.`); await say(ctx, r.ok ? '✅ Доставлено в адмін-чат.' : `❌ Не доставлено: ${esc(r.reason || '')}`); return; }
      if (a === 'daily') { await say(ctx, scheduler.dailyReportText(T.parts().date)); return; }
    }
  }

  // ---------- екрани ----------
  async function showShift(ctx, id) {
    const s = S.byId(db, id); if (!s) return;
    const kb = new InlineKeyboard().text('🕘 Початок', `fx:st:${s.id}`).text('🕔 Кінець', `fx:en:${s.id}`).row();
    if (!s.ended_at) kb.text('✅ Закрити зараз', `fx:now:${s.id}`).row();
    kb.text('🗑 Видалити', `fx:del:${s.id}`);
    await dropButtons(ctx);
    await say(ctx, `<b>${esc(s.name)}</b>\n${esc(S.line(s))}${s.edit_note ? `\nПримітка: ${esc(s.edit_note)}` : ''}`, kb);
  }
  async function showEmployee(ctx, id) {
    const emp = E.byId(db, id); if (!emp) return;
    const p = T.parts().month;
    const s = P.summary(db, emp, p);
    const kb = new InlineKeyboard();
    if (emp.telegram_id) kb.text('🔓 Відв\'язати Telegram', `em:unlink:${emp.id}`).row();
    else kb.text('🔗 Код прив\'язки', `em:code:${emp.id}`).text('✏️ Ввести Telegram ID', `em:tg:${emp.id}`).row();
    if (emp.pay_type !== 'none') kb.text('💵 Змінити ставку', `em:rate:${emp.id}`).text('💰 Зарплата', `sal:e:${emp.id}:${p}`).row().text('⛔ Штрафи', `op:l:fine:${emp.id}`).text('📜 Усі операції', `op:l:all:${emp.id}`).row();
    if (E.isOwner(ctx.emp)) kb.text("✏️ Перейменувати", `em:name:${emp.id}`);
    if (emp.role !== 'owner') {
      kb.text(emp.active ? '🚫 Прибрати зі списку' : '✅ Повернути', `em:act:${emp.id}`).row();
      kb.text(emp.role === 'employee' || emp.role === 'desk' ? '👑 Зробити адміном' : '👤 Зняти права', `em:adm:${emp.id}`);
      if (ctx.emp.role === 'owner') kb.text(emp.role === 'coowner' ? '⭐ Зняти повні права' : '⭐ Повні права', `em:full:${emp.id}`);
      if (E.isOwner(ctx.emp) && emp.pay_type === 'none' && emp.role !== 'coowner') kb.row().text(emp.role === 'desk' ? '👤 Звичайний акаунт (не рецепція)' : '🖥 Спільний акаунт рецепції', `em:desk:${emp.id}`);
      if (E.isOwner(ctx.emp) && !E.hasHistory(db, emp.id)) kb.row().text('🗑 Видалити назавжди', `em:del:${emp.id}`);
    }
    const lines = [
      `<b>${esc(emp.name)}</b> — ${E.roleText(emp)}${emp.active ? '' : ' · неактивний'}`,
      `Оплата: ${E.payText(emp)}`,
      `Telegram: ${emp.telegram_id ? `прив'язано (ID ${emp.telegram_id})` : '❌ не прив\'язано'}`,
    ];
    if (emp.pay_type !== 'none') lines.push(`${T.uaMonth(p)}: ${s.hours ? `${s.hours} · ` : s.days != null ? `${s.days} дн · ` : ''}за години ${money(s.accrued)}, бонуси ${money(s.bonuses)}, штрафи ${money(s.fines)}, аванси ${money(s.advances)}, виплати ${money(s.payouts)}`, `Залишок до виплати: <b>${money(s.balance)}</b>`);
    await say(ctx, lines.join('\n'), kb);
  }
  /** «5 год 00 хв · 500 грн + бонус 200 грн − штраф 100 грн = 600 грн» */
  function periodLine(pr) {
    const extra = (pr.bonuses ? ` + бонус ${money(pr.bonuses)}` : '') + (pr.fines ? ` − штраф ${money(pr.fines)}` : '');
    return `${pr.hours} · ${money(pr.accrued)}${extra}${extra ? ` = <b>${money(pr.earned)}</b>` : ''}`;
  }
  async function showSalary(ctx, id, month) {
    const emp = E.byId(db, id); if (!emp) return;
    const s = P.summary(db, emp, month, T.parts().month);
    const kb = new InlineKeyboard().text('◀️', `sal:e:${id}:${T.addMonths(month, -1)}`).text('▶️', `sal:e:${id}:${T.addMonths(month, 1)}`).row().text('📜 Операції', `op:l:all:${id}`).text('⛔ Штрафи', `op:l:fine:${id}`);
    await say(ctx, salaryText(emp, s), kb);
  }
  function salaryText(emp, s) {
    const p = T.parts(); const n = now();
    const cur = s.month === p.month;
    const wk = T.weekRange(p.date);
    return [
      `<b>${esc(emp.name)}</b> — ${T.uaMonth(s.month)}`,
      `Оплата: ${E.payText(emp)}`,
      cur ? `\nСьогодні: ${periodLine(P.period(db, emp, p.date, p.date, n))}` : null,
      cur ? `Цей тиждень (${T.uaDay(wk[0])}–${T.uaDay(wk[1])}): ${periodLine(P.period(db, emp, wk[0], wk[1], n))}` : null,
      `\n<b>За місяць</b>`,
      s.hours ? `Відпрацьовано: <b>${s.hours}</b>` : null,
      s.days != null ? `Робочих днів: <b>${s.days}</b>` : null,
      `За години: ${money(s.accrued)}`,
      `Бонуси: +${money(s.bonuses)}`,
      `Штрафи: −${money(s.fines)}`,
      `Нараховано за місяць: <b>${money(s.earned)}</b>`,
      `Аванси за місяць: ${money(s.advances)}`,
      `Виплати за місяць: ${money(s.payouts)}`,
      `\nУсього нараховано: ${money(s.totalEarned)} · усього видано: ${money(s.totalPaid)}`,
      `<b>Залишок до виплати: ${money(s.balance)}</b>`,
    ].filter(Boolean).join('\n');
  }
  async function showMonthly(ctx, month) {
    const [from, to] = T.monthRange(month);
    const rep = P.monthlyReport(db, month, T.parts().month);
    const lines = [`📊 <b>Місячний звіт — ${T.uaMonth(month)}</b>`];
    for (const r of rep.rows) lines.push(`\n<b>${esc(r.emp.name)}</b> (${E.payText(r.emp)})${r.emp.active ? '' : ' · неактивний'}${r.hours ? ` · ${r.hours}` : r.days != null ? ` · ${r.days} дн` : ''}\n  за години ${money(r.accrued)} · бонуси ${money(r.bonuses)} · штрафи ${money(r.fines)} · нараховано <b>${money(r.earned)}</b>\n  аванси ${money(r.advances)} · виплати ${money(r.payouts)} · залишок: <b>${money(r.balance)}</b>`);
    lines.push(`\n<b>Разом:</b> ${T.hoursText(rep.total.minutes)} · за години ${money(rep.total.accrued)} · бонуси ${money(rep.total.bonuses)} · штрафи ${money(rep.total.fines)} · аванси ${money(rep.total.advances)} · виплати ${money(rep.total.payouts)} · залишок ${money(rep.total.balance)}`);
    const revTotal = V.sum(db, from, to);
    lines.push(`<b>Витрати на персонал: ${money(rep.total.cost)}</b>${revTotal > 0 ? ` · виручка ${money(revTotal)} (${Math.round((rep.total.cost / revTotal) * 100)} %)` : ''}`);
    lines.push(`Звітів каси: ${R.between(db, from, to, 'cash').length} · фото-звітів: ${R.between(db, from, to, 'photo').length} · проблем: ${R.between(db, from, to, 'problem').length}`);
    const kb = new InlineKeyboard().text('◀️', `mr:${T.addMonths(month, -1)}`).text('📥 Excel', `mr:x:${month}`).text('▶️', `mr:${T.addMonths(month, 1)}`);
    await say(ctx, lines.join('\n'), kb);
  }
  /** Кабінет керівника: усі працівники за день / тиждень / місяць + витрати на персонал. */
  async function showCabinet(ctx, per = 'month') {
    const p = T.parts(); const n = now();
    const range = per === 'day' ? [p.date, p.date] : per === 'week' ? T.weekRange(p.date) : T.monthRange(p.month);
    const title = per === 'day' ? `сьогодні, ${T.uaDate(p.date)}` : per === 'week' ? `тиждень ${T.uaDay(range[0])}–${T.uaDay(range[1])}` : T.uaMonth(p.month);
    const working = S.working(db).map((s) => { const e = E.byId(db, s.emp_id); const min = P.shiftMinutes(s, n); return `• ${esc(s.name)} — з ${T.uaTime(s.started_at)} · ${T.hoursText(min)}${e.pay_type === 'hourly' ? ` · ${money(P.payFor(e, min))}` : ''}`; });
    const rep = P.periodReport(db, range[0], range[1], n);
    const rows = rep.rows.map((r) => `\n<b>${esc(r.emp.name)}</b>${r.emp.active ? '' : ' (неактивний)'} — ${r.hours}\n  за години ${money(r.accrued)} · бонуси ${money(r.bonuses)} · штрафи ${money(r.fines)} · <b>нараховано ${money(r.earned)}</b>\n  аванси ${money(r.advances)} · виплати ${money(r.payouts)} · до виплати <b>${money(r.balance)}</b>`);
    const revTotal = V.sum(db, range[0], range[1]);
    const cash = R.onDate(db, p.date, 'cash'); const photos = R.onDate(db, p.date, 'photo'); const problems = R.openProblems(db);
    const lines = [
      `👑 <b>Кабінет керівника</b> · ${title}`,
      `\n<b>Зараз працюють:</b>\n${working.join('\n') || '— ніхто'}`,
      `\n<b>Працівники:</b>${rows.join('') || '\n— немає працівників із зарплатою'}`,
      `\n<b>Разом:</b> ${T.hoursText(rep.total.minutes)} · за години ${money(rep.total.accrued)} · бонуси ${money(rep.total.bonuses)} · штрафи ${money(rep.total.fines)} · аванси ${money(rep.total.advances)} · виплати ${money(rep.total.payouts)}`,
      `<b>Витрати на персонал: ${money(rep.total.cost)}</b>`,
      `Виручка за період: ${revTotal > 0 ? `${money(revTotal)} · персонал ${Math.round((rep.total.cost / revTotal) * 100)} % виручки` : 'не внесено'}`,
      `Усього до виплати зараз: <b>${money(rep.total.balance)}</b>`,
      `\n<b>Звіти сьогодні:</b> каса ${cash.length} · фото ${photos.length}`,
      `<b>Відкриті проблеми:</b> ${problems.length}${problems.length ? '\n' + problems.slice(0, 5).map((r) => '• ' + esc(R.line(r))).join('\n') : ''}`,
    ];
    const mark = (k, label) => (k === per ? `• ${label} •` : label);
    const kb = new InlineKeyboard().text(mark('day', 'Сьогодні'), 'cab:day').text(mark('week', 'Тиждень'), 'cab:week').text(mark('month', 'Місяць'), 'cab:month').row()
      .text('📈 Виручка', `rev:m:${p.month}`).text('📜 Операції', 'op:l:all:0').row()
      .text('📁 Звіти за сьогодні', 'rv:today:all').text('⚠️ Проблеми', 'rv:problems').row()
      .text('📊 Місячний звіт', `mr:${p.month}`).text('📅 Історія змін', 'hs:all');
    await say(ctx, lines.join('\n'), kb);
  }
  /** Історія операцій. Власник може відкрити запис і виправити його. */
  async function showOps(ctx, { type = null, empId = null } = {}) {
    const emp = empId ? E.byId(db, empId) : null;
    const rows = P.ops(db, { empId, type, limit: 20 });
    const head = `📜 <b>${type ? `${cap(P.TYPES[type].label)}: історія` : 'Операції'}</b>${emp ? ` — ${esc(emp.name)}` : ' — усі працівники'}`;
    const total = rows.reduce((a, l) => a + l.amount, 0);
    const kb = new InlineKeyboard();
    const e = empId || 0;
    kb.text(type ? 'Усі' : '• Усі •', `op:l:all:${e}`);
    for (const [k, ty] of Object.entries(P.TYPES)) kb.text(k === type ? `• ${ty.icon} •` : ty.icon, `op:l:${k}:${e}`);
    kb.row();
    if (E.isOwner(ctx.emp)) for (const l of rows.slice(0, 10)) kb.text(`✏️ ${T.uaDay(l.ref_date)} ${emp ? '' : l.emp_name + ' '}${P.TYPES[l.type].label} ${l.amount}`.slice(0, 60), `op:v:${l.id}`).row();
    if (empId) kb.text('👥 Усі працівники', `op:l:${type || 'all'}:0`);
    await say(ctx, `${head}\n${rows.map((l) => esc(P.ledgerLine(l, { withName: !emp }))).join('\n') || '— записів ще немає'}${type && rows.length ? `\n\nРазом у списку: <b>${money(total)}</b>` : ''}${E.isOwner(ctx.emp) && rows.length ? '\n\nЩоб виправити запис — натисніть його кнопку нижче.' : ''}`, kb);
  }
  async function showOp(ctx, op) {
    const kb = new InlineKeyboard();
    if (E.isOwner(ctx.emp)) kb.text('✏️ Сума', `op:a:${op.id}`).text('💬 Коментар', `op:c:${op.id}`).text('🗑 Видалити', `op:d:${op.id}`).row();
    kb.text('⬅️ До списку', `op:l:all:${op.emp_id}`);
    await say(ctx, `<b>Запис #${op.id}</b>\n${esc(P.ledgerLine(op, { withName: true }))}\n${op.auto ? 'Нараховано автоматично з виручки' : `Додав(ла): ${esc(op.admin_name || '—')}`} · ${T.uaDateTime(op.created_at)}`, kb);
  }
  /** Виручка: день / тиждень / місяць + список по днях. */
  async function showRevenue(ctx, month) {
    const p = T.parts(); const [from, to] = T.monthRange(month); const wk = T.weekRange(p.date);
    const today = V.get(db, p.date);
    const days = V.between(db, from, to);
    const total = days.reduce((a, r) => a + r.amount, 0);
    const bonuses = P.ops(db, { type: 'bonus', from, to, limit: 5000 }).reduce((a, l) => a + l.amount, 0);
    const lines = [
      '📈 <b>Виручка</b>',
      `Сьогодні (${T.uaDay(p.date)}): ${today ? `<b>${money(today.amount)}</b>` : '⚠️ не внесено'}`,
      `Цей тиждень (${T.uaDay(wk[0])}–${T.uaDay(wk[1])}): <b>${money(V.sum(db, wk[0], wk[1]))}</b>`,
      `\n<b>${cap(T.uaMonth(month))}: ${money(total)}</b>${days.length ? ` · днів ${days.length} · у середньому ${money(Math.round(total / days.length))}` : ''}`,
      `Бонуси працівникам за місяць: ${money(bonuses)}`,
      days.length ? `\n${days.map((r) => { const b = V.bonusOn(db, r.date); return `• ${T.uaDay(r.date)} ${T.WDS[T.weekdayOf(r.date)]} — ${money(r.amount)}${b ? ` · бонуси ${money(b)}` : ''}`; }).join('\n')}` : '\nЗа цей місяць виручку ще не вносили.',
    ];
    const kb = new InlineKeyboard().text(today ? '✏️ Змінити за сьогодні' : '➕ Внести за сьогодні', 'rev:set:today').text('📅 Інша дата', 'rev:date').row()
      .text('◀️', `rev:m:${T.addMonths(month, -1)}`).text('▶️', `rev:m:${T.addMonths(month, 1)}`).row()
      .text('🎁 Умови бонусів', 'rev:rules');
    await say(ctx, lines.join('\n'), kb);
  }
  async function showRules(ctx) {
    const r = V.rules(db);
    const kb = new InlineKeyboard();
    if (E.isOwner(ctx.emp)) {
      kb.text('➕ Додати умову', 'br:add').row();
      r.tiers.forEach((t, i) => kb.text(`🗑 ${i + 1}. ${V.tierText(t)}`.slice(0, 60), `br:del:${i}`).row());
      kb.text(r.split === 'shared' ? '🔁 Зараз: ділиться порівну → зробити «кожному»' : '🔁 Зараз: кожному → зробити «ділиться порівну»', 'br:split');
    }
    await say(ctx, `🎁 <b>Умови бонусів від денної виручки</b>\n${esc(V.rulesText(r))}\n\nПрацює найвища умова, якої досягла виручка дня. Бонус отримують ті, хто мав зміну цього дня; він нараховується автоматично, щойно внесено виручку.\nЗміна умов не перераховує минулі дні — щоб перерахувати день, внесіть його виручку ще раз.`, kb);
  }
  /** Відповідь після внесення виручки + повідомлення власнику. */
  async function revenueSaved(ctx, date, res) {
    const b = res.bonus; const rev = V.get(db, date);
    const was = res.prev != null && res.prev !== rev.amount ? ` (було ${money(res.prev)})` : '';
    const all = P.ops(db, { type: 'bonus', from: date, to: date, limit: 100 }).sort((x, y) => x.emp_id - y.emp_id);
    const bonusText = all.length ? all.map((l) => `• ${esc(l.emp_name)} — ${money(l.amount)}`).join('\n')
      : !V.rules(db).tiers.length ? 'умови бонусів ще не задані' : !(b.workers || []).length ? 'ніхто не мав зміни цього дня' : 'виручка не досягла жодної умови';
    if (ctx.isAdmin) await menu(ctx, `✅ Виручка за <b>${T.uaDate(date)}</b>: <b>${money(rev.amount)}</b>${was}\n\n<b>Бонуси за день:</b>\n${bonusText}`);
    else {
      const mine = all.filter((l) => l.emp_id === ctx.emp.id).reduce((a, l) => a + l.amount, 0);
      await menu(ctx, `✅ Виручку за ${T.uaDate(date)} записано: <b>${money(rev.amount)}</b>${was}.${mine ? `\n🎁 Ваш бонус за день: <b>${money(mine)}</b>` : ''}`);
    }
    await notify.event(`📈 Виручка за ${T.uaDate(date)}: <b>${money(rev.amount)}</b>${was} · ${esc(ctx.emp.name)}\nБонуси: ${all.length ? '\n' + bonusText : bonusText}`, { actorTgId: ctx.from.id });
  }
  /** Перерахувати авто-бонуси днів, у яких змінився склад змін. */
  function rebonus(...dates) { for (const d of new Set(dates.filter(Boolean))) { try { if (V.get(db, d)) V.recalc(db, d); } catch (e) { console.error('rebonus', d, e); } } }
  async function showWorking(ctx) {
    const rows = S.working(db);
    return menu(ctx, `<b>Зараз працюють</b>\n${rows.map((s) => { const emp = E.byId(db, s.emp_id); const min = P.shiftMinutes(s, now()); return `• ${esc(s.name)} — з ${T.uaTime(s.started_at)} · ${T.hoursText(min)}${emp.pay_type === 'hourly' ? ` · ${money(P.payFor(emp, min))}` : ''}`; }).join('\n') || '— ніхто'}`);
  }
  async function showFixPick(ctx) {
    const kb = new InlineKeyboard();
    for (const emp of E.list(db)) kb.text(emp.name, `fx:emp:${emp.id}`).row();
    return say(ctx, '<b>Виправити зміну</b> — чию?', kb);
  }
  async function listReports(ctx, rows, title) {
    if (!rows.length) return say(ctx, `${esc(title)}: нічого немає.`);
    await say(ctx, `<b>${esc(title)}</b> — ${rows.length}`);
    for (const r of rows.slice(0, 10)) {
      const caption = esc(R.line(r));
      const kb = new InlineKeyboard();
      if (r.category === 'problem') kb.text(r.status === 'done' ? '↩️ Відкрити знову' : '✅ Вирішено', `rp:done:${r.id}`);
      else kb.text('💬 Коментар', `rp:cm:${r.id}`);
      try {
        if (r.kind === 'photo') await ctx.replyWithPhoto(r.file_id, { caption, reply_markup: kb });
        else if (r.kind === 'video') await ctx.replyWithVideo(r.file_id, { caption, reply_markup: kb });
        else if (r.kind === 'document') await ctx.replyWithDocument(r.file_id, { caption, reply_markup: kb });
        else await say(ctx, caption, kb);
      } catch (e) { await say(ctx, `${caption}\n(файл недоступний: ${esc(e.message)})`); }
    }
  }
  async function showHelpRoot(ctx) {
    const secs = H.sections(db);
    const kb = new InlineKeyboard();
    for (const s of secs) kb.text(`${s.section} (${s.n})`, `hp:sec:${encodeURIComponent(s.section)}`).row();
    if (ctx.isAdmin) kb.text('➕ Додати інструкцію', 'hp:add');
    await say(ctx, `🆘 <b>Допомога</b>\n${secs.length ? 'Оберіть розділ:' : 'Інструкцій ще немає.' + (ctx.isAdmin ? ' Додайте першу кнопкою нижче: назва, текст, скріншоти.' : ' Попросіть адміністратора додати.')}`, kb);
  }
  async function showSection(ctx, section) {
    const arts = H.list(db, section);
    const kb = new InlineKeyboard();
    for (const a of arts) kb.text(a.title, `hp:art:${a.id}`).row();
    if (ctx.isAdmin) kb.text('➕ Додати сюди', `hp:add:${encodeURIComponent(section)}`).row();
    kb.text('⬅️ Розділи', 'hp:root');
    await say(ctx, `📂 <b>${esc(section)}</b>\n${arts.length ? 'Оберіть інструкцію:' : 'Порожньо.'}`, kb);
  }
  async function showArticle(ctx, id) {
    const a = H.byId(db, id); if (!a) return say(ctx, 'Інструкцію не знайдено.');
    const media = H.media(a);
    for (const m of media) {
      try { if (m.kind === 'video') await ctx.replyWithVideo(m.file_id); else await ctx.replyWithPhoto(m.file_id); } catch (e) { console.error('help media', e.message); }
    }
    const kb = new InlineKeyboard();
    if (ctx.isAdmin) kb.text('✏️ Текст', `hp:edit:${a.id}`).text('🖼 Додати фото', `hp:media:${a.id}`).text('🗑', `hp:del:${a.id}`).row();
    kb.text(`⬅️ ${a.section}`, `hp:sec:${encodeURIComponent(a.section)}`);
    await say(ctx, `📘 <b>${esc(a.title)}</b>\n${esc(a.body || '')}`, kb);
  }
  async function doUpdate(ctx) {
    if (!deps.updater) return say(ctx, 'Оновлення недоступні в цьому запуску.');
    await say(ctx, '🔄 Перевіряю оновлення…');
    const c = await deps.updater.check();
    if (!c.ok) return say(ctx, `❌ Не вдалося перевірити: ${esc(c.reason)}`);
    if (!c.behind) return say(ctx, `✅ Уже остання версія (${c.local}).`);
    await say(ctx, `⬇️ Є оновлення (${c.changes.length}):\n${c.changes.map((l) => '• ' + esc(l)).join('\n')}\n\nВстановлюю і перезапускаюсь, це ~30 секунд.`);
    const r = await deps.updater.apply();
    if (!r.ok) return say(ctx, `❌ Оновлення не вдалося: ${esc(r.reason)}`);
    await notify.toGroup(`🔄 Бот оновлено ${r.from} → ${r.to}${r.deps ? ' (оновлено залежності)' : ''}. Перезапуск.`);
    setTimeout(() => (deps.restart || (() => process.exit(0)))(), 800);
  }

  // ---------- відмітки ----------
  async function doStart(ctx) {
    const r = S.start(db, ctx.emp, now());
    if (r.dup) return menu(ctx, `Зміна вже відкрита з ${T.uaTime(r.shift.started_at)} (${T.hoursText(P.shiftMinutes(r.shift, now()))}). Щоб закрити — натисніть «${left(ctx.emp)}».`);
    const t = T.uaTime(r.shift.started_at);
    await menu(ctx, `✅ Прихід відмічено: <b>${t}</b>${r.outside ? '\n⚠️ Це поза графіком (' + S.scheduleText() + '). Час збережено, власника повідомлено.' : ''}`);
    await notify.event(`${r.outside ? '⚠️ Поза графіком · ' : ''}🟢 <b>${esc(ctx.emp.name)}</b> ${E.came(ctx.emp).toLowerCase()} ${t}`, { actorTgId: ctx.from.id });
  }
  async function doEnd(ctx) {
    const r = S.end(db, ctx.emp, now());
    if (r.none) return menu(ctx, `Відкритої зміни немає. Спершу натисніть «${came(ctx.emp)}».`);
    const t = T.uaTime(r.shift.ended_at); const min = P.shiftMinutes(r.shift);
    const pay = ctx.emp.pay_type === 'hourly' ? ` · ${money(P.payFor(ctx.emp, min))}` : '';
    await menu(ctx, `✅ Зміну закрито: <b>${T.uaTime(r.shift.started_at)}–${t}</b> · ${T.hoursText(min)}${pay}${r.outside ? '\n⚠️ Це поза графіком. Час збережено, власника повідомлено.' : ''}`);
    await notify.event(`${r.outside ? '⚠️ Поза графіком · ' : ''}🔴 <b>${esc(ctx.emp.name)}</b> ${E.left(ctx.emp).toLowerCase()} ${t} · ${T.hoursText(min)}${pay}`, { actorTgId: ctx.from.id });
  }
  async function myStats(ctx) {
    const p = T.parts(); const emp = ctx.emp;
    const rows = S.forEmployee(db, emp.id, `${p.month}-01`, `${p.month}-31`);
    const open = S.openShiftOf(db, emp.id);
    const min = P.minutesMonth(db, emp.id, p.month, now());
    await menu(ctx, `<b>${esc(emp.name)} — ${T.uaMonth(p.month)}</b>\nВідпрацьовано: <b>${T.hoursText(min)}</b>${emp.pay_type === 'hourly' ? ` · ${money(P.payFor(emp, min))}` : ''}${open ? `\nЗараз на зміні з ${T.uaTime(open.started_at)} (${T.hoursText(P.shiftMinutes(open, now()))})` : ''}\n\n${rows.map((s) => '• ' + esc(S.line(s))).join('\n') || 'Змін цього місяця ще немає.'}`);
  }
  async function mySalary(ctx) {
    const emp = ctx.emp;
    if (emp.pay_type === 'none') return menu(ctx, 'Для вашого акаунта зарплата не ведеться.');
    const s = P.summary(db, emp, T.parts().month);
    const hist = P.history(db, emp.id, 5);
    await menu(ctx, salaryText(emp, s));
    await say(ctx, hist.length ? `<b>Останні операції</b>\n${hist.map((l) => esc(P.ledgerLine(l))).join('\n')}` : 'Операцій (бонусів, штрафів, авансів, виплат) ще немає.', new InlineKeyboard().text('📜 Усі мої операції', 'my:ops'));
  }
  /** Після звіту каси бот питає денну виручку. */
  async function askRevenue(ctx) {
    const date = T.parts().date; const cur = V.get(db, date);
    setFlow(ctx.from.id, { name: 'revset', data: { date, fromCash: true } });
    await say(ctx, cur ? `Виручка за сьогодні вже внесена: <b>${money(cur.amount)}</b>.\nЩоб змінити — введіть нову суму (лише число), або «Пропустити». Ще одне фото каси теж можна надіслати.` : 'Тепер вкажіть <b>денну виручку</b> в гривнях (лише число, наприклад 12500), або «Пропустити». Ще одне фото каси теж можна надіслати.', skipKb());
  }

  // ---------- файли ----------
  function mediaOf(msg) {
    if (msg.photo) { const ph = msg.photo[msg.photo.length - 1]; return { kind: 'photo', file_id: ph.file_id, file_unique_id: ph.file_unique_id, mime: 'image/jpeg', size: ph.file_size, file_name: null }; }
    if (msg.video) return { kind: 'video', file_id: msg.video.file_id, file_unique_id: msg.video.file_unique_id, mime: msg.video.mime_type || 'video/mp4', size: msg.video.file_size, file_name: msg.video.file_name || null };
    if (msg.document) return { kind: 'document', file_id: msg.document.file_id, file_unique_id: msg.document.file_unique_id, mime: msg.document.mime_type, size: msg.document.file_size, file_name: msg.document.file_name };
    return null;
  }
  async function saveReport(ctx, category, media, text) {
    const p = T.parts();
    let local_path = null;
    if (media && media.file_id && (!media.size || media.size <= config.maxDownloadBytes)) {
      const safe = (media.file_name || `${media.kind}.${media.kind === 'video' ? 'mp4' : 'jpg'}`).replace(/[^\w.\-Ѐ-ӿ]+/g, '_');
      const dest = path.join(config.dataDir, 'reports', p.date, `${media.file_unique_id || Date.now()}-${safe}`);
      try { local_path = await dl(media.file_id, dest); } catch (e) { console.error('download', e.message); }
    }
    const rep = R.add(db, { emp_id: ctx.emp.id, telegram_id: ctx.from.id, author: ctx.emp.name, date: p.date, category, kind: media ? media.kind : 'text', file_id: media && media.file_id, file_unique_id: media && media.file_unique_id, file_name: media && media.file_name, mime: media && media.mime, size: media && media.size, local_path, comment: text || (ctx.message && ctx.message.caption) || null });
    const kb = new InlineKeyboard().text('💬 Коментар', `rp:cm:${rep.id}`).row();
    for (const [cat, label] of Object.entries(R.CAT)) if (cat !== category) kb.text(`Це ${label}`, `rp:cat:${rep.id}:${cat}`);
    const big = media && media.size > config.maxDownloadBytes;
    await say(ctx, `✅ ${R.CAT[category]} <b>#${rep.id}</b> збережено\n${T.uaDateTime(rep.created_at)} · ${esc(rep.author)}${rep.comment ? `\n${esc(rep.comment)}` : ''}${big ? '\n⚠️ Файл більший за 20 МБ — збережено лише посилання в Telegram.' : ''}`, kb);
    const head = category === 'problem' ? `🚨 <b>ПРОБЛЕМА #${rep.id}</b>` : `${R.CAT[category]} #${rep.id}`;
    await notify.event(`${head} від ${esc(rep.author)} · ${T.uaDateTime(rep.created_at)}${rep.comment ? `\n${esc(rep.comment)}` : ''}`, { actorTgId: ctx.from.id });
    if (media) await notify.eventMedia(media.kind, media.file_id, `${R.CAT[category]} #${rep.id} · ${rep.author}`, { actorTgId: ctx.from.id });
    return rep;
  }

  bot.on(['message:photo', 'message:video', 'message:document'], async (ctx) => {
    if (!ctx.isPrivate) return;
    if (!ctx.emp) return notLinked(ctx);
    const f = flow(ctx.from.id);
    const media = mediaOf(ctx.message);
    if (f && f.name === 'hpmedia') {
      if (media.kind === 'document') return say(ctx, 'Для інструкцій потрібне фото або відео.', doneKb());
      H.addMedia(db, f.data.id, { kind: media.kind, file_id: media.file_id }, ctx.emp.id);
      return say(ctx, `🖼 Додано (${H.media(H.byId(db, f.data.id)).length}). Ще, або «Готово».`, doneKb());
    }
    if (f && f.name === 'hpadd' && f.step === 'media') {
      if (media.kind === 'document') return say(ctx, 'Для інструкцій потрібне фото або відео.', doneKb());
      f.data.media.push({ kind: media.kind, file_id: media.file_id });
      return say(ctx, `🖼 Додано (${f.data.media.length}). Ще, або «Готово».`, doneKb());
    }
    if (f && f.name === 'problem') {
      clearFlow(ctx.from.id);
      const rep = await saveReport(ctx, 'problem', media, f.data.text);
      return menu(ctx, `Дякую, власника повідомлено про проблему #${rep.id}.`);
    }
    const category = f && f.name === 'report' ? f.data.category : f && f.name === 'revset' && f.data.fromCash ? 'cash' : 'photo';
    clearFlow(ctx.from.id);
    await saveReport(ctx, category, media);
    if (category === 'cash') return askRevenue(ctx);
    return menu(ctx, 'Дякую! Якщо це був звіт каси або проблема — натисніть відповідну кнопку під повідомленням.');
  });

  // ---------- текст: кнопки та кроки діалогів ----------
  bot.on('message:text', async (ctx) => {
    if (!ctx.isPrivate) return;
    const text = ctx.message.text.trim();
    const uid = ctx.from.id;
    if (!ctx.emp) {
      if (/^\d{6}$/.test(text)) return redeem(ctx, text);
      return notLinked(ctx);
    }
    let f = flow(uid);
    if (text === B.cancel || text === B.menu) { clearFlow(uid); return menu(ctx, 'Скасовано.'); }
    const isButton = Object.values(B).includes(text) || text === came(ctx.emp) || text === left(ctx.emp);
    if (f && isButton && ![B.skip, B.noText, B.done].includes(text)) { clearFlow(uid); f = null; }
    if (f) return onFlowText(ctx, f, text);

    const e = ctx.emp;
    if (E.isDesk(e) && (text === came(e) || text === left(e) || text === B.stats || text === B.salary)) return menu(ctx, DESK_NOTE);
    if (text === came(e)) return doStart(ctx);
    if (text === left(e)) return doEnd(ctx);
    if (text === B.stats) return myStats(ctx);
    if (text === B.salary) return mySalary(ctx);
    if (text === B.cash || text === B.photo) {
      setFlow(uid, { name: 'report', data: { category: text === B.cash ? 'cash' : 'photo' } });
      return say(ctx, text === B.cash ? 'Сфотографуйте касу / касовий звіт і надішліть фото (можна кілька, по одному). Підпис до фото стане коментарем.' : 'Надішліть фото або відео. Підпис стане коментарем.', cancelKb());
    }
    if (text === B.problem) {
      setFlow(uid, { name: 'problem', step: 'text', data: {} });
      return say(ctx, '⚠️ Опишіть проблему одним повідомленням (що і де сталося):', cancelKb());
    }
    if (text === B.help) return showHelpRoot(ctx);
    if (!ctx.isAdmin) return menu(ctx, 'Оберіть дію кнопкою нижче.');

    if (text === B.panel || text === B.panelOld) return showCabinet(ctx, 'month');
    if (text === B.revenue) return showRevenue(ctx, T.parts().month);
    if (text === B.ops) {
      const kb = new InlineKeyboard().text('Усі працівники', 'op:l:all:0').row();
      for (const emp of E.list(db).filter((x) => x.pay_type !== 'none')) kb.text(emp.name, `op:l:all:${emp.id}`);
      kb.row().text('⛔ Усі штрафи', 'op:l:fine:0').text('🎁 Усі бонуси', 'op:l:bonus:0').row().text('➕ Усі аванси', 'op:l:advance:0').text('💸 Усі виплати', 'op:l:payout:0');
      return say(ctx, '<b>📜 Операції</b> — штрафи, аванси, виплати, бонуси. Чиї?', kb);
    }
    if (text === B.shifts) {
      return say(ctx, '<b>📅 Зміни</b>', new InlineKeyboard().text('🟢 Хто працює', 'sh:w').text('📅 Останні 30', 'hs:all').row().text('📝 Виправити / додати зміну', 'sh:fix'));
    }
    if (text === B.working) return showWorking(ctx);
    if (text === B.employees) {
      const kb = new InlineKeyboard();
      for (const emp of E.list(db, { activeOnly: false })) kb.text(`${emp.active ? '' : '🚫 '}${emp.name} · ${E.payText(emp)}${emp.telegram_id ? '' : ' · ❌ TG'}`, `em:v:${emp.id}`).row();
      kb.text('➕ Додати працівника', 'em:add');
      return say(ctx, '<b>Працівники</b> — оберіть:', kb);
    }
    if (text === B.history) {
      const kb = new InlineKeyboard().text('Усі · останні 30', 'hs:all').row();
      for (const emp of E.list(db)) kb.text(emp.name, `hs:e:${emp.id}`);
      return say(ctx, '<b>Історія змін</b> — чиї?', kb);
    }
    if (text === B.payroll) {
      const kb = new InlineKeyboard();
      for (const emp of E.list(db).filter((x) => x.pay_type !== 'none')) kb.text(emp.name, `sal:e:${emp.id}:${T.parts().month}`).row();
      return say(ctx, '<b>Зарплата</b> — чия?', kb);
    }
    if (LED_BTN[text]) {
      const type = LED_BTN[text];
      setFlow(uid, { name: 'ledger', type, step: 'emp' });
      const kb = new InlineKeyboard();
      for (const emp of E.list(db).filter((x) => x.pay_type !== 'none')) kb.text(emp.name, `led:emp:${emp.id}`).row();
      kb.text(B.cancel, 'led:no');
      return say(ctx, `${P.TYPES[type].icon} ${cap(P.TYPES[type].label)} — кому?`, kb);
    }
    if (text === B.fixShift) return showFixPick(ctx);
    if (text === B.reports) {
      return say(ctx, '<b>📁 Звіти</b>', new InlineKeyboard()
        .text('💵 Каса · сьогодні', 'rv:today:cash').text('💵 Каса · останні', 'rv:recent:cash').row()
        .text('📷 Фото · сьогодні', 'rv:today:photo').text('📷 Фото · останні', 'rv:recent:photo').row()
        .text('⚠️ Відкриті проблеми', 'rv:problems').text('⚠️ Проблеми · останні', 'rv:recent:problem').row()
        .text('🔎 Усе за датою', 'rv:date:all'));
    }
    if (text === B.monthly) return showMonthly(ctx, T.parts().month);
    if (text === B.alarm) {
      setFlow(uid, { name: 'alarm', step: 'confirm' });
      return say(ctx, '🚨 <b>Надіслати термінове повідомлення власнику та в адмін-чат?</b>', new InlineKeyboard().text('🚨 Так, надіслати', 'al:yes').text('❌ Ні', 'al:no'));
    }
    if (text === B.settings) {
      const g = notify.groupId();
      const ver = deps.updater ? await deps.updater.version() : null;
      const lines = [
        '<b>⚙️ Налаштування</b>',
        ver ? `Версія: ${esc(ver.text)}${ver.subject ? ` — ${esc(ver.subject)}` : ''}` : null,
        `Адмін-група: ${g ? `підключено (ID ${g})` : "❌ не підключено — додайте бота в групу і надішліть там /chatid"}`,
        `Власник: ${notify.ownerId() ? `ID ${notify.ownerId()}` : '❌ не прив\'язано'}`,
        `Щоденний підсумок: ${scheduler.reportTime()} (Київ)`,
        `Автозакриття зміни: о ${config.autoCloseTime} · нагадування працівнику о ${config.remindTime}`,
        `Нагадування «не відмітились»: ${db.setting('late_alert') !== '0' ? 'увімкнено (через 1 год після відкриття)' : 'вимкнено'}`,
        `Резервна копія бази: щодня о ${config.backupTime} власнику`,
        `Графік: ${S.scheduleText()}`,
        `Умови бонусів: ${V.rules(db).tiers.length || 'не задані'}`,
      ];
      return say(ctx, lines.filter(Boolean).join('\n'), new InlineKeyboard().text('🕘 Час підсумку', 'st:time').text('📊 Підсумок дня зараз', 'st:daily').row().text('💾 Копія зараз', 'st:backup').text('📣 Тест у групу', 'st:test').row().text('🔔 Нагадування вкл/викл', 'st:late').text('🎁 Умови бонусів', 'rev:rules').row().text('🔄 Оновити бота', 'st:update'));
    }
    return menu(ctx, 'Оберіть дію кнопкою нижче.');
  });

  async function onFlowText(ctx, f, text) {
    const uid = ctx.from.id;
    if (f.name === 'report') {
      clearFlow(uid);
      await saveReport(ctx, f.data.category, null, text);
      if (f.data.category === 'cash') return askRevenue(ctx);
      return menu(ctx, 'Збережено як текст. Фото можна надіслати окремо.');
    }
    if (f.name === 'revdate') {
      const d = T.parseDate(text); if (!d) return say(ctx, 'Не зрозумів дату. Формат: ДД.ММ.РРРР', cancelKb());
      if (d > T.parts().date) return say(ctx, 'Ця дата ще не настала. Введіть сьогоднішню або минулу:', cancelKb());
      const cur = V.get(db, d);
      setFlow(uid, { name: 'revset', data: { date: d } });
      return say(ctx, `Виручка за <b>${T.uaDate(d)}</b>${cur ? ` (зараз ${money(cur.amount)})` : ''}.\nВведіть суму в гривнях (ціле число):`, cancelKb());
    }
    if (f.name === 'revset') {
      if (text === B.skip) { clearFlow(uid); return menu(ctx, f.data.fromCash ? 'Дякую! Звіт каси передано власнику. Виручку можна внести пізніше.' : 'Скасовано.'); }
      const n = num(text);
      if (!Number.isInteger(n) || n < 0) return say(ctx, 'Введіть суму цілим числом, наприклад 12500:', f.data.fromCash ? skipKb() : cancelKb());
      clearFlow(uid);
      const res = V.set(db, f.data.date, n, { by: ctx.emp.id, author: ctx.emp.name });
      if (!res.ok) return menu(ctx, `❌ ${res.reason}`);
      return revenueSaved(ctx, f.data.date, res);
    }
    if (f.name === 'opamount' || f.name === 'opcomment') {
      if (!E.isOwner(ctx.emp)) { clearFlow(uid); return menu(ctx, 'Виправляти записи може лише власник.'); }
      let patch;
      if (f.name === 'opamount') { const n = num(text); if (!Number.isInteger(n) || n <= 0) return say(ctx, 'Введіть ціле число більше за 0:', cancelKb()); patch = { amount: n }; }
      else patch = { comment: text };
      clearFlow(uid);
      const r = P.editLedger(db, f.data.id, patch, ctx.emp.id);
      if (!r.ok) return menu(ctx, `❌ ${r.reason}`);
      await menu(ctx, `✅ Запис #${r.op.id} виправлено:\n${esc(P.ledgerLine(r.op, { withName: true }))}\nЗалишок ${esc(r.op.emp_name)}: <b>${money(P.balanceOf(db, E.byId(db, r.op.emp_id)).balance)}</b>`);
      return notify.event(`✏️ ${esc(ctx.emp.name)} виправив(ла) запис #${r.op.id}\nбуло: ${esc(P.ledgerLine(r.before, { withName: true }))}\nстало: ${esc(P.ledgerLine(r.op, { withName: true }))}`, { actorTgId: uid });
    }
    if (f.name === 'ruleadd') {
      if (!E.isOwner(ctx.emp)) { clearFlow(uid); return menu(ctx, 'Умови бонусів змінює лише власник.'); }
      if (f.step === 'from') {
        const n = num(text); if (!Number.isInteger(n) || n < 0) return say(ctx, 'Введіть суму цілим числом, наприклад 10000:', cancelKb());
        f.data.from = n; f.step = 'unit';
        return say(ctx, `Виручка від ${money(n)}. Який бонус?`, new InlineKeyboard().text('Фіксована сума, грн', 'br:unit:uah').text('Відсоток від виручки', 'br:unit:pct'));
      }
      if (f.step === 'value') {
        const v = num(text);
        if (!(v > 0) || (f.data.unit === 'pct' && v > 100) || (f.data.unit === 'uah' && !Number.isInteger(v))) return say(ctx, f.data.unit === 'pct' ? 'Введіть відсоток від 0 до 100, наприклад 2 або 1,5:' : 'Введіть суму цілим числом, наприклад 200:', cancelKb());
        clearFlow(uid);
        const r = V.rules(db);
        r.tiers = r.tiers.filter((t) => t.from !== f.data.from); // одна умова на поріг
        r.tiers.push({ from: f.data.from, unit: f.data.unit, value: v });
        V.setRules(db, r, ctx.emp.id);
        await menu(ctx, '✅ Умову додано.');
        return showRules(ctx);
      }
      return say(ctx, 'Оберіть тип бонусу кнопкою вище або скасуйте.', cancelKb());
    }
    if (f.name === 'problem') {
      if (f.step === 'text') {
        f.data.text = text; f.step = 'media';
        return say(ctx, 'Тепер фото або відео проблеми (можна кілька, по одному), або «Готово», якщо без фото:', doneKb());
      }
      if (text === B.done) {
        clearFlow(uid);
        const rep = await saveReport(ctx, 'problem', null, f.data.text);
        return menu(ctx, `Дякую, власника повідомлено про проблему #${rep.id}.`);
      }
      return say(ctx, 'Надішліть фото / відео або натисніть «Готово».', doneKb());
    }
    if (f.name === 'rpcomment') {
      clearFlow(uid); R.setComment(db, f.data.id, text);
      return menu(ctx, `✅ Коментар до #${f.data.id} збережено.`);
    }
    if (f.name === 'rvdate') {
      const d = T.parseDate(text); if (!d) return say(ctx, 'Не зрозумів дату. Формат: ДД.ММ.РРРР', cancelKb());
      clearFlow(uid); await menu(ctx, `Шукаю за ${T.uaDate(d)}…`);
      return listReports(ctx, R.onDate(db, d, f.data.cat), `За ${T.uaDate(d)}`);
    }
    if (f.name === 'hpadd') {
      if (f.step === 'section') { f.data.section = text.slice(0, 40); f.step = 'title'; return say(ctx, `Розділ: <b>${esc(f.data.section)}</b>\nНазва інструкції:`, cancelKb()); }
      if (f.step === 'title') { f.data.title = text.slice(0, 80); f.step = 'body'; return say(ctx, 'Текст інструкції (кроки), або Пропустити:', skipKb()); }
      if (f.step === 'body') { f.data.body = text === B.skip ? '' : text; f.step = 'media'; return say(ctx, 'Скріншоти / відео (по одному), потім «Готово»:', doneKb()); }
      if (f.step === 'media') {
        if (text !== B.done) return say(ctx, 'Надішліть фото / відео або натисніть «Готово».', doneKb());
        clearFlow(uid);
        const art = H.add(db, { section: f.data.section, title: f.data.title, body: f.data.body, media: f.data.media }, ctx.emp.id);
        await menu(ctx, `✅ Інструкцію «${esc(art.title)}» додано в розділ ${esc(art.section)}.`);
        return showArticle(ctx, art.id);
      }
    }
    if (f.name === 'hpedit') { clearFlow(uid); H.setBody(db, f.data.id, text, ctx.emp.id); await menu(ctx, '✅ Текст оновлено.'); return showArticle(ctx, f.data.id); }
    if (f.name === 'hpmedia') { if (text === B.done) { clearFlow(uid); await menu(ctx, '✅ Готово.'); return showArticle(ctx, f.data.id); } return say(ctx, 'Надішліть фото / відео або натисніть «Готово».', doneKb()); }
    if (f.name === 'ledger') {
      if (f.step === 'amount') {
        const n = num(text);
        if (!Number.isInteger(n) || n <= 0) return say(ctx, 'Введіть ціле число більше за 0, наприклад 1500:', cancelKb());
        f.data.amount = n; f.step = 'comment';
        return say(ctx, f.type === 'fine' ? 'Причина штрафу (коментар), або Пропустити:' : f.type === 'bonus' ? 'За що бонус (коментар), або Пропустити:' : 'Коментар (за що / за який період), або Пропустити:', skipKb());
      }
      if (f.step === 'comment') {
        f.data.comment = text === B.skip ? null : text; f.step = 'confirm'; f.data.nonce = nonce();
        const label = `${P.TYPES[f.type].icon} ${cap(P.TYPES[f.type].label)}`;
        return say(ctx, `${label}: <b>${money(f.data.amount)}</b> — <b>${esc(f.data.emp.name)}</b>${f.data.comment ? `\nКоментар: ${esc(f.data.comment)}` : ''}\n\nПідтвердити?`, new InlineKeyboard().text('✅ Підтвердити', `led:ok:${f.data.nonce}`).text('❌ Скасувати', 'led:no'));
      }
      return say(ctx, 'Оберіть працівника кнопкою вище або скасуйте.', cancelKb());
    }
    if (f.name === 'alarm') {
      if (f.step !== 'text') return say(ctx, 'Підтвердіть кнопкою вище або скасуйте.', cancelKb());
      clearFlow(uid);
      return sendAlarm(ctx, text === B.noText ? '' : text);
    }
    if (f.name === 'fxtime') {
      const s = S.byId(db, f.data.id); if (!s) { clearFlow(uid); return menu(ctx, 'Зміну не знайдено.'); }
      const m = text.match(/^(?:(\d{2}\.\d{2}\.\d{4})\s+)?(\d{1,2}[:.]\d{2})$/);
      const date = m && m[1] ? T.parseDate(m[1]) : s.date; const time = m ? T.parseTime(m[2]) : null;
      if (!date || !time) return say(ctx, 'Формат: ГГ:ХХ або ДД.ММ.РРРР ГГ:ХХ', cancelKb());
      const iso = T.kyivToIso(date, time);
      const r = S.edit(db, s.id, f.data.which === 'st' ? { started_at: iso, note: 'виправлено адміністратором' } : { ended_at: iso, note: 'виправлено адміністратором' }, ctx.emp.id);
      if (!r.ok) return say(ctx, `❌ ${r.reason}`, cancelKb());
      clearFlow(uid);
      rebonus(s.date, r.shift.date);
      await menu(ctx, `✅ Зміну виправлено: ${esc(r.shift.name)} ${esc(S.line(r.shift))}`);
      return notify.event(`📝 ${esc(ctx.emp.name)} виправив(ла) зміну ${esc(r.shift.name)}: ${esc(S.line(r.shift))}`, { actorTgId: uid });
    }
    if (f.name === 'fxnew') {
      if (f.step === 'date') { const d = T.parseDate(text); if (!d) return say(ctx, 'Формат: ДД.ММ.РРРР', cancelKb()); f.data.date = d; f.step = 'start'; return say(ctx, 'Час початку (ГГ:ХХ):', cancelKb()); }
      if (f.step === 'start') { const t = T.parseTime(text); if (!t) return say(ctx, 'Формат: ГГ:ХХ', cancelKb()); f.data.start = t; f.step = 'end'; return say(ctx, 'Час кінця (ГГ:ХХ) або Пропустити, щоб залишити зміну відкритою:', skipKb()); }
      if (f.step === 'end') {
        let endIso = null;
        if (text !== B.skip) { const t = T.parseTime(text); if (!t) return say(ctx, 'Формат: ГГ:ХХ або Пропустити', skipKb()); endIso = T.kyivToIso(f.data.date, t); if (endIso <= T.kyivToIso(f.data.date, f.data.start)) endIso = T.kyivToIso(T.addDays(f.data.date, 1), t); }
        const r = S.create(db, f.data.empId, T.kyivToIso(f.data.date, f.data.start), endIso, ctx.emp.id);
        if (!r.ok) return say(ctx, `❌ ${r.reason}`, cancelKb());
        clearFlow(uid);
        rebonus(r.shift.date);
        await menu(ctx, `✅ Зміну додано: ${esc(r.shift.name)} ${esc(S.line(r.shift))}`);
        return notify.event(`📝 ${esc(ctx.emp.name)} додав(ла) зміну ${esc(r.shift.name)}: ${esc(S.line(r.shift))}`, { actorTgId: uid });
      }
    }
    if (f.name === 'emname') {
      if (!E.isOwner(ctx.emp)) { clearFlow(uid); return menu(ctx, 'Перейменувати може лише власник.'); }
      const r = E.rename(db, f.data.id, text, ctx.emp.id);
      if (!r.ok) return say(ctx, `❌ ${esc(r.reason)}. Введіть інше ім'я:`, cancelKb());
      clearFlow(uid);
      await menu(ctx, `✅ ${esc(r.before)} тепер <b>${esc(r.emp.name)}</b>. Зміни, зарплата й операції залишились за цим працівником.`);
      await notify.event(`👥 ${esc(ctx.emp.name)} перейменував(ла) працівника: ${esc(r.before)} → ${esc(r.emp.name)}`, { actorTgId: uid });
      return showEmployee(ctx, r.emp.id);
    }
    if (f.name === 'emtg') {
      const id = Number(text); if (!Number.isInteger(id) || id <= 0) return say(ctx, 'Telegram ID — це число, наприклад 123456789:', cancelKb());
      clearFlow(uid);
      const r = E.link(db, f.data.id, id, ctx.emp.id);
      await menu(ctx, r.ok ? '✅ Прив\'язано.' : `❌ ${r.reason}`);
      return r.ok ? showEmployee(ctx, f.data.id) : undefined;
    }
    if (f.name === 'emrate') {
      if (f.step === 'amount') {
        const n = Number(text.replace(/\s/g, '')); if (!Number.isInteger(n) || n < 0) return say(ctx, 'Введіть ціле число:', cancelKb());
        f.data.rate = n; f.step = 'confirm'; f.data.nonce = nonce();
        const emp = E.byId(db, f.data.id);
        return say(ctx, `Змінити ставку <b>${esc(emp.name)}</b>: ${E.payText(emp)} → <b>${n} грн</b>?`, new InlineKeyboard().text('✅ Так', `em:rateok:${emp.id}:${f.data.nonce}`).text('❌ Ні', 'fx:cancel'));
      }
      return say(ctx, 'Підтвердіть кнопкою вище або скасуйте.', cancelKb());
    }
    if (f.name === 'emadd') {
      if (f.step === 'name') { if (text.length < 2) return say(ctx, "Ім'я закоротке:", cancelKb()); f.data.name = text; f.step = 'pt'; return say(ctx, 'Тип оплати:', new InlineKeyboard().text('За годину', 'em:pt:hourly').text('За день', 'em:pt:daily').text('За місяць', 'em:pt:monthly').row().text('Без зарплати (адміністратор)', 'em:pt:none')); }
      if (f.step === 'rate') { const n = Number(text.replace(/\s/g, '')); if (!Number.isInteger(n) || n < 0) return say(ctx, 'Введіть ціле число:', cancelKb()); f.data.rate = n; f.step = 'g'; return say(ctx, 'Як підписати кнопки?', new InlineKeyboard().text('Прийшла / Пішла', 'em:g:f').text('Прийшов / Пішов', 'em:g:m')); }
      return say(ctx, 'Оберіть кнопкою вище або скасуйте.', cancelKb());
    }
    if (f.name === 'sttime') {
      const t = T.parseTime(text); if (!t) return say(ctx, 'Формат: ГГ:ХХ, наприклад 22:30', cancelKb());
      clearFlow(uid); db.setting('daily_report_time', t); db.audit(ctx.emp.id, 'settings.daily_time', { t });
      return menu(ctx, `✅ Щоденний підсумок надсилатиметься о ${t}.`);
    }
    clearFlow(uid);
    return menu(ctx, 'Оберіть дію кнопкою нижче.');
  }

  async function sendAlarm(ctx, msg) {
    const p = T.parts();
    const body = `🚨🚨🚨 <b>ТЕРМІНОВО</b>\nВід: <b>${esc(ctx.emp.name)}</b>\n${T.uaDate(p.date)} ${p.time}\n${msg ? esc(msg) : '(без тексту)'}`;
    const ownerId = notify.ownerId(); const groupId = notify.groupId();
    const toOwner = ownerId && ownerId !== ctx.from.id ? await notify.send(ownerId, body) : (ownerId === ctx.from.id ? { ok: true, self: true } : { ok: false, reason: 'власника не прив\'язано' });
    const toGroup = groupId ? await notify.send(groupId, body) : { ok: false, reason: 'адмін-групу не підключено' };
    db.prepare('INSERT INTO alerts (admin_id, author, text, delivered_owner, delivered_group) VALUES (?, ?, ?, ?, ?)').run(ctx.emp.id, ctx.emp.name, msg, toOwner.ok ? 1 : 0, toGroup.ok ? 1 : 0);
    const lines = [
      toOwner.ok ? (toOwner.self ? '✅ Ви — власник, повідомлення записано' : '✅ Доставлено власнику') : `❌ Власнику НЕ доставлено: ${esc(toOwner.reason || 'помилка Telegram')}`,
      toGroup.ok ? '✅ Доставлено в адмін-чат' : `❌ В адмін-чат НЕ доставлено: ${esc(toGroup.reason || 'помилка Telegram')}`,
    ];
    if (!toOwner.ok && !toGroup.ok) lines.push('\n⚠️ Тривогу НЕ доставлено нікому. Зателефонуйте власнику.');
    await menu(ctx, lines.join('\n'));
  }

  bot.catch((err) => { console.error('bot error', err.error || err); });
  bot.flows = flows;
  return bot;
}

module.exports = { createBot, B, came, left };
