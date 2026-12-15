// Telegram-бот NEXORA без зависимостей.
// 1. Заявки приходят основателю с кнопками «Взял в работу», «Ответил», «Спам».
//    Заявка с сайта приходит в Telegram только сигналом — без имени, контакта и описания: они уходят на почту (serve.mjs, mail.mjs),
//    чтобы персональные данные из формы не передавались за границу. Заявка из бота — с именем и ником: клиент сам пишет в Telegram.
// 2. Кнопка «Заявки» внизу экрана основателя: сводка по статусам, кто ждёт ответа, что в работе.
//    Для неё бот хранит только служебный учёт (номер сообщения, тип, откуда, даты, статус) — без имён и контактов.
//    Имена и контакты остаются только в самих сообщениях Telegram.
// 3. Если заявку не взяли за remindAfterMin минут — бот напоминает (учёт переживает перезапуск).
// 4. Клиентам бот показывает цены, принимает заявку и даёт написать человеку.
// 5. Основатель может посмотреть бота глазами клиента: /demo, выход — /stop.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const PRICES = 'Сайты — от 9 000 ₽\nЛендинги — от 9 000 ₽\nTelegram-боты — от 5 000 ₽\n\nТочная цена зависит от задачи, назовём её после короткого разговора.';
const NEED = { '': 'Не выбрано', site: 'Сайт', landing: 'Лендинг', bot: 'Бот', other: 'Другое' };
const STATUS = { take: 'Взял в работу', done: 'Ответил', spam: 'Спам' };
const FROM = { 'Сайт': 'с сайта', 'Бот': 'из бота' };
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (t = Date.now()) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const age = ms => ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))} мин` : ms < 48 * 3600e3 ? `${Math.round(ms / 3600e3)} ч` : `${Math.round(ms / 86400e3)} дн`;
const OWNER_KB = { keyboard: [[{ text: 'Заявки' }]], resize_keyboard: true, is_persistent: true };

// учёт заявок: { leads: [{ id, need, source, test, at, status, statusAt, reminded }], keyboard }
function openStore(path) {
  const d = { leads: [], keyboard: false };
  try { Object.assign(d, JSON.parse(readFileSync(path, 'utf8'))); } catch {}
  const save = () => {
    if (!path) return;
    d.leads = d.leads.slice(-300);
    try { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path + '.tmp', JSON.stringify(d)); renameSync(path + '.tmp', path); }
    catch (e) { console.error('Бот, учёт заявок:', e.message); }
  };
  return { d, save };
}

export function startBot({ token, chatId, contactUrl, siteUrl, remindAfterMin = 120, store: storePath }) {
  const policyUrl = /^https?:\/\/[^\s"<>]+$/.test(siteUrl || '') ? siteUrl.replace(/\/+$/, '') + '/privacy.html' : '';
  const api = async (method, body = {}, ms = 15000) => {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
    const j = await r.json().catch(() => ({ ok: false, description: 'HTTP ' + r.status }));
    if (!j.ok) { const e = new Error(`${method}: ${j.description}`); e.code = j.error_code; throw e; }
    return j.result;
  };
  const say = (chat, text, keyboard) => api('sendMessage', { chat_id: chat, text, parse_mode: 'HTML',
    link_preview_options: { is_disabled: true }, ...(keyboard && { reply_markup: { inline_keyboard: keyboard } }) });
  const sayOwner = text => api('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: OWNER_KB });

  const { d: db, save } = openStore(storePath);
  const find = id => db.leads.find(l => l.id === id);

  /* ---------- заявки основателю ---------- */
  const statusRow = [{ text: 'Взял в работу', callback_data: 'st:take' }, { text: 'Ответил', callback_data: 'st:done' }, { text: 'Спам', callback_data: 'st:spam' }];

  // contact: { text: html, url: ссылка на чат или null }
  // signal: true — сигнал без имени, телефона и описания (заявки с сайта); nick — ник Telegram, если клиент указал его как контакт
  async function sendLead({ need = '', name, contact, about = '', from = '', source = 'Сайт', test = false, signal = false, nick = '' }) {
    const lines = [
      `<b>${test ? 'ТЕСТ · ' : ''}Новая заявка: ${esc(NEED[need] || NEED.other)}</b>`,
      `Откуда: ${esc(source)}${from ? ` · работа «${esc(from)}»` : ''}`,
      ...(signal ? [nick && `Telegram: <a href="https://t.me/${nick}">@${nick}</a>`, nick ? 'Имя и описание — в письме на почте.' : 'Имя, контакт и описание — в письме на почте.'] : [
        `Имя: ${esc(name)}`,
        `Контакт: ${contact.text}`,
        about && `\nО проекте:\n${esc(about)}`,
      ]),
    ].filter(Boolean);
    const kb = [statusRow];
    if (!signal && contact.url) kb.unshift([{ text: 'Написать клиенту', url: contact.url }]);
    if (signal && nick) kb.unshift([{ text: 'Написать клиенту', url: `https://t.me/${nick}` }]);
    const m = await say(chatId, lines.join('\n'), kb);
    db.leads.push({ id: m.message_id, need: NEED[need] ? need : 'other', source, test, at: Date.now(), status: 'new' });
    save();
  }

  // заявка, которой нет в учёте (пришла до его появления), — восстанавливаем служебные поля из текста сообщения
  function fromMessage(m) {
    const t = m.text || '', label = (t.match(/Новая заявка: ([^\n]+)/) || [])[1];
    const need = Object.keys(NEED).find(k => k && NEED[k] === label) || 'other';
    const source = (t.match(/Откуда: (Сайт|Бот)/) || [])[1] || 'Сайт';
    const l = { id: m.message_id, need, source, test: t.startsWith('ТЕСТ'), at: (m.date || 0) * 1000 || Date.now(), status: 'new' };
    db.leads.push(l); return l;
  }

  async function onStatus(q) {
    const st = q.data.slice(3), m = q.message;
    if (!STATUS[st] || !m?.text) return api('answerCallbackQuery', { callback_query_id: q.id });
    const l = find(m.message_id) || fromMessage(m);
    l.status = st; l.statusAt = Date.now(); save();
    // текст и разметку берём из самого сообщения, поэтому кнопки работают и после перезапуска сервера
    const body = m.text.replace(/\n\nСтатус: [^\n]*$/, '');
    const urlRow = (m.reply_markup?.inline_keyboard || []).filter(r => r.some(b => b.url));
    const keyboard = st === 'spam' ? [] : [...urlRow, statusRow.filter(b => b.callback_data !== q.data)];
    await api('editMessageText', { chat_id: m.chat.id, message_id: m.message_id, text: `${body}\n\nСтатус: ${STATUS[st]} · ${fmt()}`,
      entities: (m.entities || []).filter(e => e.offset + e.length <= body.length), link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard } }).catch(e => { if (!/not modified/.test(e.message)) throw e; });
    await api('answerCallbackQuery', { callback_query_id: q.id, text: STATUS[st] });
  }

  /* ---------- сводка ---------- */
  const label = l => `${l.test ? 'ТЕСТ · ' : ''}${NEED[l.need] || NEED.other} · ${FROM[l.source] || l.source} · ${fmt(l.at)}`;

  async function overview() {
    const now = Date.now(), n = s => db.leads.filter(l => l.status === s).length;
    const wait = db.leads.filter(l => l.status === 'new').slice(-10).reverse();
    const work = db.leads.filter(l => l.status === 'take').slice(-10).reverse();
    const lines = [`<b>Заявки</b>`, `Новые: ${n('new')} · В работе: ${n('take')} · Ответил: ${n('done')} · Спам: ${n('spam')}`];
    const buttons = []; let i = 0;
    const add = l => { i++; buttons.push({ text: `${i}. Открыть`, callback_data: 'o:' + l.id }); return i; };
    if (wait.length) lines.push('', '<b>Ждут ответа</b>', ...wait.map(l => `${add(l)}. ${esc(label(l))} — ${age(now - l.at)} без ответа`));
    if (work.length) lines.push('', '<b>В работе</b>', ...work.map(l => `${add(l)}. ${esc(label(l))} — взял ${fmt(l.statusAt)}`));
    if (!wait.length && !work.length) lines.push('', db.leads.length ? 'Новых заявок и заявок в работе нет.' : 'Заявок пока нет.');
    const rows = []; for (let k = 0; k < buttons.length; k += 3) rows.push(buttons.slice(k, k + 3));
    return say(chatId, lines.join('\n'), rows.length ? rows : undefined);
  }

  // «Открыть»: отвечаем на исходную заявку — нажатие на цитату переносит к ней, там имя и контакт
  async function onOpen(q) {
    const id = Number(q.data.slice(2)), l = find(id);
    try {
      await api('sendMessage', { chat_id: chatId, text: `Заявка: ${l ? label(l) : id}. Нажмите на цитату, чтобы перейти к ней.`,
        reply_parameters: { message_id: id, allow_sending_without_reply: false } });
      await api('answerCallbackQuery', { callback_query_id: q.id });
    } catch {
      await api('answerCallbackQuery', { callback_query_id: q.id, text: 'Сообщение с этой заявкой удалено', show_alert: true }).catch(() => {});
    }
  }

  setInterval(async () => {
    const now = Date.now(); let changed = false;
    for (const l of db.leads) {
      if (l.status !== 'new' || l.reminded || now - l.at < remindAfterMin * 60e3 || now - l.at > 24 * 3600e3) continue;
      l.reminded = true; changed = true;
      await api('sendMessage', { chat_id: chatId, text: `Заявка ждёт ответа больше ${remindAfterMin >= 60 ? Math.round(remindAfterMin / 60) + ' ч' : remindAfterMin + ' мин'}`,
        reply_parameters: { message_id: l.id, allow_sending_without_reply: true } }).catch(e => console.error('Бот, напоминание:', e.message));
    }
    if (changed) save();
  }, 60e3).unref();

  // кнопка «Заявки» появляется у основателя сама, один раз
  if (!db.keyboard) sayOwner('Внизу экрана появилась кнопка «Заявки»: по ней бот присылает сводку — что ждёт ответа и что в работе.')
    .then(() => { db.keyboard = true; save(); }).catch(e => console.error('Бот, кнопка «Заявки»:', e.message));

  /* ---------- бот для клиентов ---------- */
  const users = new Map();  // id → { step, need, about } — разговор, пока клиент оформляет заявку
  const sent = new Map();   // id → время последней заявки
  const demo = new Set();   // основатель в режиме «как видит клиент»

  const menu = () => [
    [{ text: 'Цены', callback_data: 'c:prices' }, { text: 'Оставить заявку', callback_data: 'c:lead' }],
    [...(siteUrl ? [{ text: 'Наши работы', url: siteUrl }] : []), { text: 'Написать человеку', url: contactUrl }],
  ];
  const hello = chat => say(chat, '<b>NEXORA</b>\nДелаем сайты, лендинги и Telegram-ботов.\n\nЗдесь можно узнать цены и оставить заявку. Ответит живой человек.', menu());
  const askNeed = chat => say(chat, 'Что нужно сделать?', [
    [{ text: 'Сайт', callback_data: 'c:need:site' }, { text: 'Лендинг', callback_data: 'c:need:landing' }],
    [{ text: 'Бот', callback_data: 'c:need:bot' }, { text: 'Другое', callback_data: 'c:need:other' }]]);

  function clientContact(u) {
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || 'клиент';
    return u.username
      ? { text: `<a href="https://t.me/${u.username}">@${esc(u.username)}</a>`, url: `https://t.me/${u.username}` }
      : { text: `<a href="tg://user?id=${u.id}">${esc(name)}</a> (без ника)`, url: `tg://user?id=${u.id}` };
  }

  async function onClientButton(q) {
    const chat = q.message.chat.id, u = q.from, d = q.data.slice(2);
    await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    if (d === 'prices') return say(chat, PRICES, [[{ text: 'Оставить заявку', callback_data: 'c:lead' }]]);
    if (d === 'lead') { users.set(u.id, { step: 'need' }); return askNeed(chat); }
    if (d.startsWith('need:')) {
      users.set(u.id, { step: 'about', need: d.slice(5) });
      return say(chat, 'Опишите в паре предложений, что за проект и что должно получиться.');
    }
    const s = users.get(u.id);
    if (d === 'again') { users.set(u.id, { step: 'need' }); return askNeed(chat); }
    if (d === 'send' && s?.step === 'confirm') {
      users.delete(u.id);
      const last = sent.get(u.id) || 0;
      if (Date.now() - last < 10 * 60e3) return say(chat, 'Заявка уже у нас, скоро ответим. Если срочно — напишите человеку.', [[{ text: 'Написать человеку', url: contactUrl }]]);
      sent.set(u.id, Date.now());
      const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || '—';
      try {
        await sendLead({ need: s.need, name, contact: clientContact(u), about: s.about, source: 'Бот', test: demo.has(u.id) });
        return say(chat, 'Спасибо, заявка у нас. Ответим вам здесь, в Telegram.', [[{ text: 'Цены', callback_data: 'c:prices' }]]);
      } catch (e) {
        console.error('Бот, заявка:', e.message); sent.delete(u.id);
        return say(chat, 'Не получилось отправить заявку. Напишите, пожалуйста, человеку напрямую.', [[{ text: 'Написать человеку', url: contactUrl }]]);
      }
    }
    return hello(chat);
  }

  async function onClientText(m) {
    const u = m.from, text = (m.text || '').trim(), s = users.get(u.id);
    if (text.startsWith('/start') || !s) { users.delete(u.id); return hello(m.chat.id); }
    if (s.step === 'about') {
      if (!text) return say(m.chat.id, 'Напишите, пожалуйста, текстом.');
      s.about = text.slice(0, 1500); s.step = 'confirm';
      return say(m.chat.id, `<b>Проверьте заявку</b>\nЧто нужно: ${esc(NEED[s.need] || NEED.other)}\nО проекте: ${esc(s.about)}\n\nНажимая «Отправить», вы соглашаетесь, что мы получим ваше имя и ник в Telegram и это описание, чтобы ответить на заявку. Заявка из бота хранится в Telegram (иностранный сервис) не дольше 6 месяцев.${policyUrl ? ` <a href="${policyUrl}">Политика обработки данных</a>` : ' Политика обработки данных — на сайте NEXORA.'}`,
        [[{ text: 'Отправить', callback_data: 'c:send' }, { text: 'Заново', callback_data: 'c:again' }]]);
    }
    return say(m.chat.id, 'Выберите вариант кнопкой выше или начните заново: /start');
  }

  /* ---------- разбор входящих ---------- */
  async function handle(up) {
    if (up.callback_query) {
      const q = up.callback_query, isOwner = q.message?.chat.id === chatId && q.from.id === chatId;
      if (q.data?.startsWith('st:') && isOwner) return onStatus(q);
      if (q.data?.startsWith('o:') && isOwner) return onOpen(q);
      if (q.data?.startsWith('c:') && q.message?.chat.type === 'private') return onClientButton(q);
      return api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    }
    const m = up.message;
    if (!m || m.chat.type !== 'private' || !m.from) return;
    if (m.chat.id === chatId) {
      const t = (m.text || '').trim();
      if (t === 'Заявки' || t === '/zayavki') return overview();
      if (t === '/demo') { demo.add(chatId); await say(chatId, 'Режим клиента включён: дальше бот ведёт себя так, как видят его клиенты. Ваши заявки придут с пометкой ТЕСТ. Выход: /stop'); return hello(chatId); }
      if (t === '/stop') { demo.delete(chatId); users.delete(chatId); return sayOwner('Режим клиента выключен.'); }
      if (demo.has(chatId)) return onClientText(m);
      return sayOwner('Сюда приходят заявки с сайта и из бота. Под заявкой есть кнопки: написать клиенту и отметить статус. Если заявку не взяли в работу, бот напомнит.\n\nСводка по заявкам — кнопка «Заявки» внизу.\nПосмотреть бота глазами клиента: /demo');
    }
    return onClientText(m);
  }

  (async function poll() {
    let offset = 0;
    for (;;) {
      try {
        const ups = await api('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 40000);
        for (const up of ups) { offset = up.update_id + 1; await handle(up).catch(e => console.error('Бот:', e.message)); }
      } catch (e) {
        // 409 — бот уже слушают в другом месте (например, второй запущенный сервер)
        console.error('Бот, связь с Telegram:', e.message);
        await sleep(e.code === 409 ? 30000 : 5000);
      }
    }
  })();

  return { sendLead };
}
