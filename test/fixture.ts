/**
 * Локальный fixture-сервер, имитирующий структуру ETIS:
 * связанные HTML-страницы, CSS с @import и url(), JS, картинка,
 * редирект, 404, условный GET (304) и POST-эхо.
 * Позволяет тестировать весь конвейер ELMS без обращения к сети.
 */

import http from 'node:http';
import { URL } from 'node:url';

const PNG_HEX = [
  '89504e470d0a1a0a0000000d4948445200000001000000010806',
  '0000001f15c4890000000d49444154789c626001000000ffff03',
  '000006000557bfabd40000000049454e44ae426082',
].join('');
const PNG_BYTES = Buffer.from(PNG_HEX, 'hex');

const ETIS_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>ETIS fixture</title>
<link rel="stylesheet" href="/style.css">
<script src="/app.js"></script>
</head><body>
<h1>ETIS главная</h1>
<a href="stu_et.show_etis?p_id=1">Оценки</a>
<a href="/stu.signs">Мои оценки</a>
<a href="/stu.current">Оценки в семестре</a>
<a href="/stu.absence">Пропущенные занятия (5)</a>
<a href="/plain.html">Простая страница</a>
<a href="/redir">Редирект</a>
<a href="mailto:admin@psu.ru">Почта</a>
<a href="https://external.example/page">Внешняя ссылка</a>
<img src="/logo.png" alt="logo">
</body></html>`;

const PAGE_1 = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Страница 1</title></head><body>
<a href="/stu_et.show_etis?p_id=2">Дальше</a>
<a href="/etis.html">Назад</a>
<a href="/missing.html">404</a>
<table>
  <tr><th>Предмет</th><th>Часы</th><th>Отметка</th></tr>
  <tr><td>Физика</td><td>12</td><td>Н</td></tr>
  <tr><td>Матан</td><td>3</td><td>зачёт</td></tr>
</table>
</body></html>`;

const PAGE_2 = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Страница 2</title></head><body><p>конец цепочки</p></body></html>`;

const PLAIN_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Plain</title></head><body><p id="marker">PLAIN-ORIGINAL</p></body></html>`;

const STYLE_CSS = `@import "extra.css";
body { background: url('/logo.png'); font-family: sans-serif; }`;

const EXTRA_CSS = 'p { color: #c00; }';
const APP_JS = 'console.log("elms-fixture");';

const dynamicPage = (id: string): string =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Dynamic ${id}</title></head>` +
  `<body><p>DYNAMIC-${id}</p><a href="/plain.html">к plain</a></body></html>`;

export interface Fixture {
  url: string;
  port: number;
  stop(): Promise<void>;
  start(): Promise<void>;
}

export function startFixture(): Promise<Fixture> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://fixture.local');
    const pathname = u.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    const send = (status: number, body: string | Buffer, headers: Record<string, string> = {}): void => {
      res.writeHead(status, headers);
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(body);
    };

    if (method === 'POST' && pathname === '/submit') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        send(200, 'posted:' + Buffer.concat(chunks).toString('utf-8'), { 'Content-Type': 'text/plain; charset=utf-8' });
      });
      return;
    }

    switch (pathname) {
      case '/etis.html': {
        const inm = req.headers['if-none-match'];
        if (inm && inm.includes('etis-v1')) {
          send(304, '', { ETag: 'W/"etis-v1"' });
          return;
        }
        send(200, ETIS_HTML, {
          'Content-Type': 'text/html; charset=utf-8',
          ETag: 'W/"etis-v1"',
          'Last-Modified': 'Wed, 21 Oct 2026 07:28:00 GMT',
        });
        return;
      }
      case '/stu_et.show_etis': {
        if (u.searchParams.get('p_id') === '1') {
          return send(200, PAGE_1, { 'Content-Type': 'text/html; charset=utf-8' });
        }
        if (u.searchParams.get('p_id') === '2') {
          return send(200, PAGE_2, { 'Content-Type': 'text/html; charset=utf-8' });
        }
        return send(404, 'unknown p_id', { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      case '/plain.html':
        return send(200, PLAIN_HTML, { 'Content-Type': 'text/html; charset=utf-8' });
      case '/style.css':
        return send(200, STYLE_CSS, { 'Content-Type': 'text/css; charset=utf-8' });
      case '/extra.css':
        return send(200, EXTRA_CSS, { 'Content-Type': 'text/css; charset=utf-8' });
      case '/app.js':
        return send(200, APP_JS, { 'Content-Type': 'application/javascript; charset=utf-8' });
      case '/logo.png':
        return send(200, PNG_BYTES, { 'Content-Type': 'image/png' });
      case '/redir':
        return send(302, '', { Location: '/plain.html' });
      case '/missing.html':
        return send(404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      case '/stu.signs': {
        // Имитация stu.signs: итоговые оценки, структура как в ETIS
        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Мои оценки</title></head><body>
<table>
  <tr><th colspan="4" align="left">1 семестр (1 курс) , конец промежуточной аттестации 01.02.2026 </th></tr>
  <tr><th class="subheader">Дисциплина</th><th class="subheader">Оценка</th><th class="subheader">Дата</th><th class="subheader">Преподаватель</th></tr>
  <tr onmouseover="this.bgColor='#FFFDBF'"><td>Физическая культура [СПО, 9 кл]</td><td align="center"><font color="green">зачет</font></td><td align="center"><font color="gray">24.12.2025</font></td><td>Нургалиева Е.В.</td></tr>
  <tr><th colspan="4" align="left">2 семестр (1 курс) , конец промежуточной аттестации 05.07.2026 </th></tr>
  <tr><th class="subheader">Дисциплина</th><th class="subheader">Оценка</th><th class="subheader">Дата</th><th class="subheader">Преподаватель</th></tr>
  <tr><td>Биология [СПО, 9 кл]</td><td align="center"><font color="green">5</font></td><td align="center"><font color="gray">30.04.2026</font></td><td>Шаравьёва Ю.О.</td></tr>
  <tr><td>География [СПО, 9 кл]</td><td align="center"><font color="green">4</font></td><td align="center"><font color="gray">30.04.2026</font></td><td>Наговицына Е.С.</td></tr>
</table>
<table>
  <tr><td>Биология (тема реферата)</td><td>27</td><td>лаб</td><td>входное тестирование</td></tr>
</table>
</body></html>`;
        return send(200, html, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      case '/stu.current': {
        // Имитация stu.signs?p_mode=current: h3-дисциплины + таблицы текущих баллов
        const mk = (discipline: string, topic: string, gradeSpan: string): string =>
          `<h3>${discipline}</h3>` +
          `<table class="common"><tbody>` +
          `<tr><th rowspan="2">Тема</th><th rowspan="2">Вид работы</th><th rowspan="2">Вид контроля</th><th rowspan="2">Оценка</th><th rowspan="2">Проходной балл</th><th colspan="2">Балл в рейтинг</th><th rowspan="2">Дата</th><th rowspan="2">Преподаватель</th></tr>` +
          `<tr><th>текущий</th><th>максимальный</th></tr>` +
          `<tr><td>${topic}</td><td align="center">лаб</td><td align="center">входное тестирование</td><td align="center">${gradeSpan}</td><td align="center">14</td><td align="center"></td><td align="center">0</td><td align="center">03.09.2026</td><td>Ершова О. Н.</td></tr>` +
          `<tr><td>Всего:</td><td>49</td><td>100</td></tr>` +
          `</tbody></table>`;
        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Текущие оценки</title></head><body>
<div><a href="?p_mode=current&amp;p_term=2">2 семестр</a> <a href="?p_mode=current&amp;p_term=4">4 семестр</a></div>
${mk('Иностранный язык [СПО]', 'Тема 1.1 Произношение звуков.', '<span style="border-bottom:1px dashed;">27</span>')}
${mk('История [СПО]', 'Раздел 1. Направления развития регионов.', '')}
</body></html>`;
        return send(200, html, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      case '/stu.absence': {
        // Имитация stu.absence: меню + таблица (красные = неуважительные,
        // зелёные = уважительные) + сводка числами
        const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Пропуски</title></head><body>
<ul class="nav"><li><a href="/stu.absence">Пропущенные занятия (5)</a></li></ul>
<table>
  <tr><th>&nbsp;</th><th>Дата занятия</th><th>Дисциплина</th><th>Вид работы</th><th>Преподаватель</th></tr>
  <tr><td align="right">1</td><td><font color="red">24.09.2026</font></td><td>Физика [СПО]</td><td>Проведение лабораторных работ</td><td>Ершова О.</td></tr>
  <tr><td align="right">2</td><td><font color="red">26.09.2026</font></td><td>История [СПО]</td><td>Проведение практических занятий</td><td>Оборина Е.</td></tr>
  <tr><td align="right">3</td><td><font color="green" title="командировка">05.10.2026</font></td><td>Математика [СПО]</td><td>Проведение практических занятий</td><td>Журавлева А.</td></tr>
</table><br>
Всего пропущено занятий: 3 <br>
Из них по уважительной причине: 1 <br>
<b>По неуважительной причине: 2</b>
</body></html>`;
        return send(200, html, { 'Content-Type': 'text/html; charset=utf-8' });
      }
      case '/notebook':
        return send(200, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Notebook</title></head><body><p>NOTEBOOK-ORIGINAL</p></body></html>', {
          'Content-Type': 'text/html; charset=utf-8',
        });
      case '/authed':
        // Имитация защищённой страницы: без cookie — форма входа (как stu.login у ETIS)
        if ((req.headers.cookie ?? '').includes('sess=ok')) {
          return send(200, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Authed</title></head><body><p>AUTHED-CONTENT</p></body></html>', {
            'Content-Type': 'text/html; charset=utf-8',
          });
        }
        return send(200, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Вход</title></head><body><form action="stu.login" method="post"><input name="p_password"></form></body></html>', {
          'Content-Type': 'text/html; charset=windows-1251',
        });
      case '/dynamic.html':
        return send(200, dynamicPage(u.searchParams.get('p_id') ?? 'x'), {
          'Content-Type': 'text/html; charset=utf-8',
        });
      default:
        return send(404, `no route ${pathname}`, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  });
  server.keepAliveTimeout = 250; // быстрые циклы stop/start в тестах

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const fixture: Fixture = {
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        stop: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
        start: () =>
          new Promise<void>((done) => {
            server.listen(addr.port, '127.0.0.1', () => done());
          }),
      };
      resolve(fixture);
    });
  });
}
