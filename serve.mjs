// Портфолио: node serve.mjs → http://localhost:8790
// Без зависимостей. Отдаёт страницы, принимает заявки на /api/lead и запускает Telegram-бота (bot.mjs).
// Заявка с сайта: имя, контакт и описание уходят только письмом на почту (mail.mjs, Яндекс — серверы в России),
// в Telegram — только сигнал без персональных данных. Без настроек почты заявки с сайта не принимаются.
// Настройки ({ token, chatId, contactUrl, siteUrl, remindAfterMin, mail: { user, pass, to } }) лежат ВНЕ папки сайта: путь в NEXORA_BOT_CONFIG,
// по умолчанию ~/.nexora/portfolio-bot.json. Рядом бот ведёт служебный учёт заявок portfolio-leads.json — без имён и контактов.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startBot } from './bot.mjs';
import { makeMailer } from './mail.mjs';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT) || 8790;
const HOST = process.env.HOST || '127.0.0.1';
// наружу отдаём только страницы, шрифты и снимки — код, отчёты и заметки из папки не видны
const PUBLIC = /^(?:index\.html|privacy\.html|fonts\/[\w.-]+\.(?:woff2|txt)|shots\/(?:[\w-]+\/)*[\w.-]+\.(?:webp|png))$/;
// работы из портфолио, с которых можно отправить заявку (поле from)
const WORKS = ['', 'FULL LIFE LAB', 'Кабанчик VPN', 'G&Z Store'];
const NOT_FOUND = '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Страница не найдена · NEXORA</title>'
  + '<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#141312;color:#F2EDE4;font:16px/1.5 system-ui,sans-serif;text-align:center">'
  + '<main><p style="font-size:20px;margin:0 0 12px">Такой страницы нет</p><a href="/" style="color:#FF5A36">На главную NEXORA</a></main></body></html>';
// сервер не должен падать из-за одной ошибки в обработке запроса
process.on('unhandledRejection', e => console.error('Необработанная ошибка:', e?.message || e));
const TYPES = { '.html': 'text/html; charset=utf-8', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8' };

/* ---------- бот ---------- */
const CONFIG_PATH = process.env.NEXORA_BOT_CONFIG || join(homedir(), '.nexora', 'portfolio-bot.json');
let bot = null, mailer = null;
try {
  const c = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  if (/^\d+:[\w-]{30,}$/.test(c.token) && Number.isInteger(c.chatId) && /^https:\/\//.test(c.contactUrl || '')) bot = startBot({ ...c, store: join(dirname(CONFIG_PATH), 'portfolio-leads.json') });
  else console.warn('Настройки бота неполные, заявки приниматься не будут:', CONFIG_PATH);
  if (c.mail) { try { mailer = makeMailer(c.mail); } catch (e) { console.warn('Настройки почты неполные:', e.message); } }
  if (!mailer) console.warn('Нет настроек почты (mail: { user, pass }), заявки с сайта приниматься не будут:', CONFIG_PATH);
} catch { console.warn('Нет настроек бота, заявки приниматься не будут:', CONFIG_PATH); }

const NEED = ['', 'site', 'landing', 'bot', 'other'];
const NEED_RU = { '': 'не выбрано', site: 'сайт', landing: 'лендинг', bot: 'бот', other: 'другое' };
const str = (v, max) => typeof v === 'string' && v.trim().length <= max ? v.trim() : null;

// не больше 3 заявок с одного адреса за 10 минут и 30 всего за час
const hits = new Map(); let all = [];
function tooMany(ip) {
  const now = Date.now();
  all = all.filter(t => now - t < 3600e3);
  const mine = (hits.get(ip) || []).filter(t => now - t < 600e3);
  if (mine.length >= 3 || all.length >= 30) return true;
  mine.push(now); all.push(now); hits.set(ip, mine);
  if (hits.size > 5000) hits.clear();
  return false;
}

// письмо с заявкой: ник Telegram дополняем ссылкой, чтобы ответить в одно касание
function leadMail(v) {
  const m = v.contact.match(/^(?:@|(?:https?:\/\/)?t\.me\/)([A-Za-z0-9_]{4,32})$/);
  const when = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return [
    `Имя: ${v.name}`,
    `Контакт: ${v.contact}${m ? ` — https://t.me/${m[1]}` : ''}`,
    `Что нужно: ${NEED_RU[v.need]}`,
    v.from && `Работа: ${v.from}`,
    v.about && `\nО проекте:\n${v.about}`,
    `\nПолучена: ${when} (мск), с сайта.`,
    'Хранить не дольше 6 месяцев после последнего сообщения — так написано в политике.',
  ].filter(Boolean).join('\n');
}

function readBody(req, limit = 8192) {
  return new Promise((ok, fail) => {
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > limit) { fail(new Error('too big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => ok(Buffer.concat(parts).toString('utf8')));
    req.on('error', fail);
  });
}

async function lead(req, res) {
  const reply = (code, msg) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(msg)); };
  if (!bot || !mailer) return reply(503, { ok: false });
  if (!/^application\/json/.test(req.headers['content-type'] || '')) return reply(415, { ok: false });
  let d;
  try { d = JSON.parse(await readBody(req)); } catch { return reply(400, { ok: false }); }
  // скрытое поле: человек его не видит, спам-боты заполняют — делаем вид, что всё хорошо
  if (d && typeof d.website === 'string' && d.website.trim()) return reply(200, { ok: true });
  const v = {
    name: str(d?.name, 80), contact: str(d?.contact, 80), about: str(d?.about ?? '', 1500),
    from: WORKS.includes(d?.from ?? '') ? (d?.from ?? '') : null, need: NEED.includes(d?.need ?? '') ? (d?.need ?? '') : null,
  };
  if (!v.name || !v.contact || v.about === null || v.from === null || v.need === null || d.consent !== true) return reply(400, { ok: false });
  if (tooMany(req.socket.remoteAddress || '')) return reply(429, { ok: false });
  try { await mailer(`Заявка с сайта: ${NEED_RU[v.need]}`, leadMail(v)); }
  catch (e) { console.error('Заявка не ушла на почту:', e.message); return reply(502, { ok: false }); }
  reply(200, { ok: true });
  // в Telegram — сигнал без имени, телефона и описания; ник Telegram — только если клиент сам указал его как контакт
  const nick = (v.contact.match(/^(?:@|(?:https?:\/\/)?t\.me\/)([A-Za-z0-9_]{4,32})$/) || [])[1] || '';
  bot.sendLead({ need: v.need, from: v.from, source: 'Сайт', signal: true, nick }).catch(e => console.error('Сигнал в Telegram не ушёл:', e.message));
}

/* ---------- сервер ---------- */
createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/lead') {
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
    return lead(req, res).catch(e => {
      console.error('Ошибка заявки:', e.message);
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); return res.end(); }
  let path;
  try { path = decodeURIComponent(url).replace(/^\/+/, ''); } catch { res.writeHead(400); return res.end(); }
  const file = path || 'index.html';
  const missing = () => { res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(NOT_FOUND); };
  if (!PUBLIC.test(file)) return missing();
  try {
    const body = await readFile(join(ROOT, file));
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch { missing(); }
}).listen(PORT, HOST, () => console.log(`Портфолио: http://localhost:${PORT}${bot && mailer ? ' · заявки: на почту, сигнал в Telegram' : ''}`));
