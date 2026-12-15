// Отправка письма через SMTP без зависимостей (по умолчанию — Яндекс Почта, smtp.yandex.ru:465, TLS).
// Нужен пароль приложения Яндекса (не основной пароль от почты). Настройки лежат вне папки сайта, см. serve.mjs.
import tls from 'node:tls';
import net from 'node:net';
import { randomUUID } from 'node:crypto';

const b64 = s => Buffer.from(s, 'utf8').toString('base64');
const ADDR = /^[^\s<>@,;:"]+@[^\s<>@,;:"]+\.[^\s<>@,;:"]+$/;

export function makeMailer({ user, pass, to = user, host = 'smtp.yandex.ru', port = 465, secure = true }) {
  if (!ADDR.test(user || '') || !ADDR.test(to || '') || !pass) throw new Error('почта: нужны адрес и пароль приложения');

  return async function sendMail(subject, text) {
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    sock.setEncoding('utf8');
    sock.setTimeout(20000, () => sock.destroy(new Error('SMTP: нет ответа')));
    let buf = '', pending = null, failed = null;
    const fail = e => { failed ||= e; if (pending) { const p = pending; pending = null; p.fail(e); } };
    // ответ сервера готов, когда пришла последняя строка вида «250 текст» (строки «250-…» — продолжение)
    const pump = () => {
      if (!pending) return;
      const m = buf.match(/(?:^|\r\n)(\d{3}) [^\r\n]*\r\n/);
      if (!m) return;
      const end = m.index + m[0].length, reply = { code: Number(m[1]), text: buf.slice(0, end) };
      buf = buf.slice(end);
      const p = pending; pending = null; p.ok(reply);
    };
    sock.on('data', c => { buf += c; pump(); });
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('SMTP: соединение закрыто')));
    const cmd = async (line, ok) => {
      if (line !== null) sock.write(line + '\r\n');
      const r = await new Promise((res, rej) => { if (failed) return rej(failed); pending = { ok: res, fail: rej }; pump(); });
      if (!ok.includes(r.code)) throw new Error(`SMTP ${r.code}: ${r.text.trim().slice(0, 200)}`);
      return r;
    };
    try {
      await cmd(null, [220]);
      await cmd('EHLO nexora', [250]);
      await cmd('AUTH LOGIN', [334]);
      await cmd(b64(user), [334]);
      await cmd(b64(pass), [235]);
      await cmd(`MAIL FROM:<${user}>`, [250]);
      await cmd(`RCPT TO:<${to}>`, [250, 251]);
      await cmd('DATA', [354]);
      const msg = [
        `From: NEXORA <${user}>`, `To: <${to}>`, `Subject: =?UTF-8?B?${b64(subject)}?=`,
        `Date: ${new Date().toUTCString()}`, `Message-ID: <${randomUUID()}@nexora>`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
        b64(text).replace(/.{76}/g, '$&\r\n'),
      ].join('\r\n');
      await cmd(msg + '\r\n.', [250]);
      sock.end('QUIT\r\n');
    } catch (e) { sock.destroy(); throw e; }
  };
}
