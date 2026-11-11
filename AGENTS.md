# AGENTS.md — ELMS (ETIS Local Mirror System)

Документ для AI-агентов и разработчиков: по нему можно взять проект с нуля,
не читая всю историю. Если факты из этого файла противоречат коду — верен код,
но обнови этот файл (он поддерживается вручную).

## 1. Что это

ELMS — персональное локальное зеркало и прокси-слой для студенческого портала
ПГНИУ ETIS (`https://student.psu.ru/pls/stu_cus_et/`). Контент скачивается в
локальный кэш (SQLite + файлы), отдаётся с `127.0.0.1:8642` мгновенно даже без
сети; поверх отдачи работают необратимо-выключаемые «слои подстановок» (режимы
«Пропуски», «Оценки», generic-правила), которые меняют только HTTP-ответ,
но не кэш. Проект **строго персональный**: один экземпляр = один человек =
одна сессия ETIS.

## 2. Быстрый старт

```bash
cd elms
npm install        # Node >= 20 (лучше 22/24 — prebuilds better-sqlite3)
npm test           # интеграционные тесты (~131 проверок), без доступа в сеть
npm run serve      # прокси + админка на http://127.0.0.1:8642
npm run crawl      # BFS-обход источника (нужна сеть и, для контента, ELMS_COOKIE)
npm run sync       # обновить устаревшее (conditional GET)
npm run status     # статистика хранилища
npm run reset      # удалить storage/ (кэш + БД)
```

Конфиг: `.env` (см. `.env.example`). Ключевое: `ELMS_ORIGIN`, `ELMS_COOKIE`
(сессия ETIS; без неё источник отвечает формой входа), `ELMS_TTL_HOURS`,
`ELMS_CRAWL_*`.

Хранилище: `storage/` (файлы `storage/files/`, БД `storage/elms.sqlite`,
отчёты `crawl-report.json` / `sync-report.json`). **Не передавать вместе с
проектом**: `storage/` содержит персональные данные, `.env` — cookie сессии.

## 3. Стек и структура

TypeScript (ESM, NodeNext), запуск через `tsx`; express 4, better-sqlite3 12,
cheerio 1. Тесты — самописный runner (`test/integration.ts`), fixture-сервер
без сети (`test/fixture.ts`). Сборка `tsc` (typecheck: `npm run build` / `tsc --noEmit`).

```
src/
  index.ts     CLI (crawl|serve|sync|status|reset) + cmdReset
  config.ts    loadConfig(): дефолты → .env → env → overrides; PROJECT_ROOT
  types.ts     ResourceRecord, OverrideRecord/Kind, отчёты CrawlReport/SyncReport
  urls.ts      маппинг URL ↔ локальное имя (ключевой модуль, см. §5)
  db.ts        SQLite: таблицы resources / overrides / settings; CRUD + hits
  storage.ts   атомарная запись файлов + fs.watch (hot reload), self-write grace
  charset.ts   windows-1251 → UTF-8 (ETIS отдаёт 1251)
  fetcher.ts   fetch к источнику: manual redirect, conditional GET, лимиты, таймаут
  persist.ts   saveResource(): ЕДИНАЯ точка «файл+запись БД меняются вместе»
  rewrite.ts   извлечение/перезапись ссылок (mirror-режим для краулера, proxy-режим)
  crawler.ts   BFS от startPath + второй проход перезаписи по полной карте
  sync.ts      синхронизация: только устаревшие, status='edited' защищён
  proxy.ts     Express-сервер: дерево решений (§6), слои подстановок (§7), /admin
  overrides.ts applyOverrides: replace_text / replace_in_row / hide_row (generic)
  absence.ts   transformAbsence(html, isAbsencePage, mode): 'green' | 'none'
  grades.ts    transformGrades: правила kind='grade' (дисциплина → оценка)
  editor.ts    REST /api/* (list, map, stats, edit, overrides, settings)
assets/
  admin.html   админка (2 вкладки; см. §8)
test/
  fixture.ts   локальный HTTP-сервер, имитирующий ETIS (etis/absence/signs/...)
  integration.ts  runner: разделы 0–13, каждый — консольный заголовок [N]
```

## 4. Запуск тестов и типовая петля разработки

```bash
npx tsc -p tsconfig.json --noEmit && npm test
```

- Тесты **полностью оффлайн**: `test/fixture.ts` поднимает HTTP-сервер с
  реалистичной структурой ETIS (etis.html с меню, stu.absence с red/green
  строками и сводкой, stu.signs с оценками + decoy-строка, redirect, 404,
  conditional GET 304, POST-эхо, страница логина у /authed).
- Новый функционал = новый раздел `[N]` в integration.ts + маршрут в fixture.
- Тесты держат серверы открытыми: в конце обязательно
  `server.closeAllConnections?.(); server.close(); await fixture.stop(); db.close();`
  иначе undici keep-alive удерживает процесс.
- Тест-хранилище: `.tmp-test-<pid>`, при падении сохраняется для отладки,
  при успехе удаляется.

## 5. Маппинг URL ↔ файлы (src/urls.ts) — ИНВАРИАНТ

Схема имён безопасна для Windows/NTFS и Express (никаких `%`):

```
https://host/pls/stu_cus_et/stu_et.show_etis?p_id=5
  → pls/stu_cus_et/stu_et.show_etis~~q_p_id_x3D5.html
```

- сегменты пути сохраняются; небезопасные символы → `_xHH` (hex UTF-8-байта);
- query приписывается маркером `~~q_` к последнему сегменту, внутри query
  безопасен только `[A-Za-z0-9._-]`;
- расширение дописывается ПОСЛЕ query по Content-Type (page без расширения
  получает `.html`: `stu.absence` → `stu.absence.html`);
- **обратный поиск**: `parseLocalPath` отщепляет расширение из хвоста query;
  в прокси запрос ищется и по original_url, и по local_path (Всегда, не
  только при `~~q_` — баг №1 в истории, см. §10);
- коллизии имён разрешает `db.allocateLocalPath` суффиксом `-h<hash8(url)>`.

## 6. Прокси: дерево решений (GET/HEAD; POST → прозрачный форвардинг)

Статус ветки — заголовок `X-ELMS-Cache`; оригинал — `X-ELMS-Original-Url`;
все ответы `Cache-Control: no-store`.

| Ситуация | Действие | Метка |
|---|---|---|
| хит, свежий (TTL) | отдача из файла | `HIT` |
| хит устарел; 304 | touchFetched, отдача | `REVALIDATED` |
| хит устарел; 200 | saveResource(proxy-rewrite), отдача | `UPDATED` |
| хит устарел; сеть мертва | 503 + ссылка `?elms_fallback=1` | `ORIGIN-ERROR` |
| …и в запросе `elms_fallback=1` | отдача устаревшей копии | `STALE-FALLBACK` |
| мисс; 200 | saveResource, отдача | `MISS-FILLED` |
| мисс; сеть мертва | 503 | `ORIGIN-ERROR` |
| источник: форма входа под чужим URL | НЕ кэшировать, проброс + `X-ELMS-Warning: login-required` | (ORIGIN) |
| 3xx/4xx/5xx источника | проброс как есть | `ORIGIN` |
| POST/PUT/DELETE | прозрачный форвардинг | `BYPASS` |

Ключевые функции: `cleanOriginUrl` (срезает `elms_*`-параметры),
`candidateOriginalUrls` (пробует original_url → local_path → путь без
добавленного расширения), `looksLikeLogin` (regex `action="...stu.login`
по `body.toString('latin1')` — ASCII-детект без разбора кодировки),
`serveRecord` (отдача + все слои подстановок).

Cookie: конфиг `ELMS_COOKIE` + cookie браузера (Set-Cookie источника
перезаписывается на локальный домен) → можно входить в ETIS прямо через прокси.

## 7. Слои подстановок при отдаче HTML (serveRecord, по порядку)

ВСЕ слои меняют **только HTTP-ответ**. Файлы кэша и записи `resources`
никогда не модифицируются → выключение слоя мгновенно возвращает оригинал.
Суммарное число изменений — заголовок `X-ELMS-Overrides`; счётчики `hits`
у правил растут в БД.

1. **generic-правила** (`overrides.applyOverrides`, `kind`):
   - `replace_text` — find→replace в текстовых узлах (onlyTables=true — только
     внутри `<table>`; isRegex — JS-regex с флагом g; skip script/style/…);
   - `replace_in_row` — в `<tr>`, чей текст содержит `rowContains`;
   - `hide_row` — удалить `<tr>` с `rowContains`.
   Вхождение **регистрозависимо** (осознанно: «Н» не ловит «Матан»).
2. **«Пропуски»** (`absence.transformAbsence`, настройка `absenceMode`):
   - меню на всех страницах: `Пропущенные занятия (N)` → `Пропущенные занятия`;
   - isAbsencePage = `/stu\.absence/i` по originalUrl/localPath;
   - `green`: удалить только `<tr>` с `color="red"` (неуважительные),
     зелёные (`color="green"` = уважительные) остаются и перенумеровываются,
     сводка = числу зелёных, строка «По неуважительной причине» стирается;
   - `none`: вся таблица с red/green → `<p>Пропущенных занятий нет</p>`,
     все три строки сводки стираются.
3. **«Оценки»** (`grades.transformGrades`, правила `kind='grade'`):
   `{rowContains: подстрока дисциплины, replace: новая оценка}`;
   строка-кандидат: ≥4 td, td0 содержит дисциплину (регистр НЕ важен),
   td1 содержит `<font>` (иначе строка пропускается — см. decoy в fixture);
   заменяется текст ВНУТРИ font (цвет сохраняется); дата/преподаватель нет.
4. **«Оценки в семестре»** (`grades.transformCurrentScores`, `kind='score'`):
   страница `stu.signs?p_mode=current` — на дисциплину `<h3>` + таблица
   (Тема|Вид работы|Вид контроля|Оценка|Проходной|Рейтинг тек|макс|Дата|Преп);
   ячейка оценки = 4-я td (`<span style="border-bottom:1px dashed">27</span>`
   или пустая). Правило `{rowContains: полный текст Темы (td0), replace}`.
   Кандидат: td ≥ 9 (шапки/«Всего:» мимо), td0 содержит rowContains.
   Пустая td3 заполняется. UI-редактор: карточка «📊 Оценки в семестре» —
   семестры из навигации страницы (`p_term=N`, незакэшированный тянется
   через прокси fetch'ем), предметы из h3; парсер `parseCurrent()` в admin.html.

Хранение: `overrides` (правила, hits, enabled) и `settings` (k/v: `absenceMode`)
в SQLite; API — §9.

UI редактора оценок (админка, карточка «🎓 Оценки»): клиентский парсер
`parseSigns()` в admin.html раскладывает закэшированную `stu.signs` на
семестры (`<th colspan>…семестр…` → секция; строки с 4 td и `<font>` в td1 →
предметы), рисует выпадающие списки «семестр → предмет» и таблицу семестра
с contenteditable-ячейкой оценки. «Сохранить» батчем POST/PUT-ит правила
kind='grade' (rowContains = полное имя предмета). Если тот же парсер нужен
на сервере — выносить в src/, не дублировать.

## 8. Реальная разметка ETIS (проверено на живом кэше) — ИНВАРИАНТ

- **Меню на каждой странице**: `<a href="...stu.absence">Пропущенные занятия (5)</a>`
  — число в скобках = неуважительные пропуски; текст, не таблица.
- **stu.absence**: одна таблица; шапка `<th>`; строка пропуска:
  `<td>N</td><td><font color="red">24.09.2026</font></td><td>Дисциплина</td>…`;
  уважительные — `<font color="green" title="командировка">`. Под таблицей:
  `Всего пропущено занятий: 6 <br>Из них по уважительной причине: 1 <br><b>По неуважительной причине: 5</b>`.
  Некоторый контент ETIS рендерит JS-ом (класс `cgrldatarow`) — кэшированный
  HTML может быть оболочкой без таблиц.
- **stu.signs** (итоговые оценки): группы семестров `<th colspan="4">`,
  шапки `<th class="subheader">Дисциплина|Оценка|Дата|Преподаватель</th>`,
  строка: `<td>Биология [СПО, 9 кл]</td><td align="center"><font color="green">5</font></td>
  <td align="center"><font color="gray">30.04.2026</font></td><td>ФИО</td>`.
  `stu.signs?p_mode=current` — 9 таблиц «Тема|Вид работы|Вид контроля|
  Оценка(текущ|макс)|Проходной|Рейтинг|Дата|Преп» — слой grade их не трогает.
- В меню ETIS есть и свои зелёные шрифты (пункт «Факультативы») — проверка
  «зелёных нет» через `includes('color="green"')` на реальной странице ложно
  падает; смотри отсутствие таблицы / наличие текста «Пропущенных занятий нет».

## 9. API (все JSON; ошибки `{error:{code,message}}`)

```
GET  /api/health                     {ok, origin, stats}
GET  /api/list?kind=&status=&q=&limit=&offset=   список ресурсов
GET  /api/map                        карта originalUrl ↔ localPath
GET  /api/stats                      агрегаты
GET  /api/edit/<localPath>[?encoding=base64]     содержимое файла
PUT  /api/edit/<localPath>           тело = новый контент → status='edited'
POST /api/edit/<localPath>/revert    перекачать из источника (rewrite proxy)
GET  /api/overrides                  список правил (включая kind='grade')
POST /api/overrides                  создать (валидация по kind)
PUT  /api/overrides/:id              обновить (enabled=false = выключить)
DELETE /api/overrides/:id            удалить
GET  /api/settings                   {absenceMode: 'off'|'green'|'none'}
PUT  /api/settings                   {absenceMode} (строгая валидация, 400)
GET  /admin                          админка (assets/admin.html, отдаётся с диска
                                     при каждом запросе — правки без рестарта)
```

`localPath` в /api/edit — путь внутри filesDir с защитой от traversal.

## 10. Грабли и инварианты (каждый — реальный баг из истории)

1. **better-sqlite3 не биндит boolean** — `isEditable` конвертируется в 0/1
   в `db.upsert`. Новые поля — только number/string/bigint/Buffer/null.
2. **const после `return` в функции-фабрике = TDZ ReferenceError** (LOGIN_FORM_RE
   был объявлен после `return {app}` в createProxyApp). Модульные константы —
   на уровень модуля.
3. **Обратный маппинг расширений**: страница источника без расширения
   (`stu.absence`) хранится как `stu.absence.html`; запрос `/stu.absence.html`
   должен находить запись по local_path даже без `~~q_`-маркера.
4. **Логин-оболочки**: при мёртвой сессии ETIS отдаёт форму входа со статусом
   200. Прокси обязан НЕ кэшировать её (иначе логин перезапишет реальные
   данные ресурса). Проверка — `looksLikeLogin`.
5. **Кириллица + бэкслэши в JSON через Git Bash heredoc** ломаются даже в
   quoted `'EOF'`. Скрипты для живого сервера/правил — писать файлом (Write
   tool) и запускать `node file.mjs`; `$()` в node -e в Bash исполняется как
   command substitution.
6. **`selfWrites` в storage**: fs.watch с окном SELF_WRITE_GRACE_MS=1200 мс —
   наши собственные записи не считаются внешними правками. В тестах перед
   «внешней» правкой ждать >1.5 с.
7. **Windows**: остановка фонового сервера через TaskStop не убивает node —
   порт 8642 остаётся занят (EADDRINUSE). Убивать:
   `PID=$(netstat -ano | grep ":8642.*LISTENING" | awk '{print $5}' | head -1); taskkill //F //PID $PID`.
   Двойной слэш в taskkill обязателен (Git Bash).
8. **Кодировки**: ETIS отдаёт windows-1251; после перезаписи всё в UTF-8
   (`charset=utf-8` в Content-Type). Консольный вывод Git Bash может показывать
   mojibake — это косметика, файлы корректны.
9. **bulk-rename кавычек**: при массовой замене в файлах grep'нить оба варианта
   кавычек (`'/absence'` и `"/absence"` — case-метка не совпала и осталась).
10. **Express 4 wildcard** `app.all('*', ...)` и `'/edit/*'` в router — ок для
    Express 4 (в Express 5 синтаксис другой — не обновлять бездумно).
11. **`?elms_fallback=1` / `?elms_refresh=1`** — служебные параметры прокси,
    срезаются перед запросом к источнику.
12. **Сессия ETIS умирает** (и особенно после передачи .env другому) —
    перелогин через прокси `http://127.0.0.1:8642/pls/stu_cus_et/stu.login`.

## 11. Как расширять (типовые задачи)

- **Новый встроенный слой** (по образцу absence/grades):
  1. `src/<name>.ts` — чистая функция `(html, ctx) → {html, changes, firedRules?}`;
  2. интеграция в `serveRecord` (после absence, до grades; суммировать
     `totalChanges`, бампить hits);
  3. при необходимости — ключ в `settings` + белый список в editor.ts;
  4. карточка в админке на вкладке «Оценки и Н»;
  5. раздел в integration.ts + маршрут в fixture.ts; прогнать typecheck+tests.
- **Новое поле в overrides**: миграция схемы — `CREATE TABLE IF NOT EXISTS`
  не добавит колонку к существующей БД; либо новая таблица, либо `ALTER TABLE`
  в try/catch при инициализации.
- **Новый API**: editor.ts, ошибка — `fail(res, code, 'code', msg)`.
- **Новая страница в fixture**: маршрут + при необходимости ссылка из
  ETIS_HTML (краулер сам её закэширует).

## 12. Политики (НЕ обсуждать заново, уже решено)

- Проект персональный. **Отказывать**: публичный мультипользовательский хостинг,
  где чужие люди логинятся в ETIS через этот сервер (по форме — фишинг);
  подмена данных «для показа третьим лицам» (комиссия/родители); скрытие
  доступа к оригиналу; маскировка факта правок.
- Все правки — локальные, прозрачные (`X-ELMS-Overrides`), обратимые
  (off/удаление правила/revert). Это отличает инструмент от подделки.
- Передача проекта другому: без `storage/`, `.env`, `node_modules`;
  получатель делает `npm install && npm run reset && npm run serve` и входит
  своим аккаунтом. Команда `npm run reset` предупреждает о скомпрометированной
  cookie.

## 13. Статус (2026-11-10)

- Тесты: **131/131**; typecheck чист; сервер живо проверен против реального
  ETIS (с network) и на реальном кэше пользователя.
- Известное: сеть до student.psu.ru периодически недоступна с машины
  пользователя (устаревшие страницы → 503 с fallback-ссылкой); часть данных
  ETIS рендерится клиентским JS — если понадобится править такое, слои
  придётся расширять на JSON/AJAX-ответы.
- Админка: `assets/admin.html` — 2 вкладки; generic-правила API-only.
