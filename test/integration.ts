/**
 * Интеграционный тест ELMS: полный цикл против локального fixture-сервера.
 *
 * Проверяет: маппинг URL, BFS-обход + второй проход перезаписи, SQLite-карту,
 * прокси decision tree (HIT / MISS-FILLED / REVALIDATED / STALE-FALLBACK / 503),
 * офлайн-отдачу, прозрачный POST, API редактирования и hot reload, синхронизацию.
 *
 * Запуск: npm test
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { loadConfig, PROJECT_ROOT, type ElmsConfig } from '../src/config.js';
import { crawl } from '../src/crawler.js';
import { ElmsDb } from '../src/db.js';
import { createProxyApp } from '../src/proxy.js';
import { Storage } from '../src/storage.js';
import { syncResources } from '../src/sync.js';
import { localPathFor, parseLocalPath, canonicalize } from '../src/urls.js';
import { startFixture } from './fixture.js';

let passed = 0;
const failures: string[] = [];
function check(cond: unknown, msg: string): void {
  if (cond) {
    passed++;
  } else {
    failures.push(msg);
    console.error('  FAIL:', msg);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const TMP = path.join(PROJECT_ROOT, `.tmp-test-${process.pid}`);

function makeConfig(origin: string): ElmsConfig {
  const storageDir = TMP;
  return loadConfig({
    origin,
    basePath: '/',
    startPath: '/etis.html',
    scopePaths: ['/'],
    storageDir,
    dbFile: path.join(storageDir, 'elms.sqlite'),
    filesDir: path.join(storageDir, 'files'),
    ttlMs: 3_600_000, // 1 час
    crawl: { maxPages: 50, maxDepth: 3, delayMs: 0 },
  });
}

async function main(): Promise<void> {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const fixture = await startFixture();
  const cfg = makeConfig(fixture.url);
  const storage = new Storage(cfg.filesDir);
  const db = new ElmsDb(cfg.dbFile);

  // --- 0. Маппинг URL -------------------------------------------------------
  console.log('\n[0] маппинг URL');
  check(localPathFor('http://h/pls/stu_cus_et/etis.html', '') === 'pls/stu_cus_et/etis.html', 'простой путь');
  check(
    localPathFor('http://h/pls/stu_cus_et/stu_et.show_etis?p_id=5', '.html') ===
      'pls/stu_cus_et/stu_et.show_etis~~q_p_id_x3D5.html',
    'путь с query'
  );
  const parsed = parseLocalPath('pls/stu_cus_et/stu_et.show_etis~~q_p_id_x3D5.html');
  check(parsed.query === 'p_id=5', 'декодирование query');
  check(parsed.pathCandidates.includes('/pls/stu_cus_et/stu_et.show_etis'), 'кандидат без расширения');
  check(canonicalize('http://h/a?b=1#frag') === 'http://h/a?b=1', 'canonicalize убирает hash');

  // --- 1. Crawler & Indexer --------------------------------------------------
  console.log('\n[1] BFS-обход и индексация');
  const report = await crawl(cfg, db, storage);
  check(report.errors.every((e) => e.url.endsWith('/missing.html')), 'единственная ошибка — missing.html');
  const urls = new Set(db.list({ limit: 1000 }).map((r) => r.originalUrl));
  check(urls.has(`${fixture.url}/etis.html`), 'etis.html в карте');
  check(urls.has(`${fixture.url}/stu_et.show_etis?p_id=1`), 'страница p_id=1 в карте');
  check(urls.has(`${fixture.url}/stu_et.show_etis?p_id=2`), 'страница p_id=2 в карте');
  check(urls.has(`${fixture.url}/plain.html`), 'plain.html в карте');
  check(urls.has(`${fixture.url}/style.css`), 'style.css в карте');
  check(urls.has(`${fixture.url}/extra.css`), 'extra.css (из @import) в карте');
  check(urls.has(`${fixture.url}/app.js`), 'app.js в карте');
  check(urls.has(`${fixture.url}/logo.png`), 'logo.png в карте');
  check(!urls.has(`${fixture.url}/missing.html`), '404 не попал в карту');
  check(!urls.has('https://external.example/page'), 'внешняя ссылка не зеркалится');

  const etis = db.getByOriginalUrl(`${fixture.url}/etis.html`);
  check(!!etis && etis.rewrittenAt !== null, 'etis.html переписан (второй проход)');
  const etisHtml = etis ? storage.read(etis.localPath).toString('utf-8') : '';
  check(etisHtml.includes('href="/stu_et.show_etis~~q_p_id_x3D1.html"'), 'ссылка p_id=1 переписана в локальное имя');
  check(etisHtml.includes('href="/plain.html"'), 'plain.html остался абсолютным путём');
  check(etisHtml.includes('href="mailto:admin@psu.ru"'), 'mailto не тронут');
  check(etisHtml.includes('https://external.example/page'), 'внешняя ссылка не тронута');
  check(fs.existsSync(path.join(cfg.storageDir, 'crawl-report.json')), 'crawl-report.json записан');

  const style = db.getByOriginalUrl(`${fixture.url}/style.css`);
  const styleText = style ? storage.read(style.localPath).toString('utf-8') : '';
  check(styleText.includes('@import "/extra.css"'), '@import переписан');
  check(styleText.includes(`url('/logo.png')`), 'url() в CSS указывает на локальную копию');
  const logo = db.getByOriginalUrl(`${fixture.url}/logo.png`);
  check(!!logo && logo.kind === 'image' && !logo.isEditable, 'картинка: kind=image, not editable');

  // --- 2. Proxy: запуск и Cache Hit -----------------------------------------
  console.log('\n[2] прокси: cache hit');
  const { app, dispose } = createProxyApp(cfg, db, storage);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  let res = await fetch(`${base}/etis.html`);
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'HIT', 'GET /etis.html → HIT');
  check((res.headers.get('content-type') ?? '').includes('text/html'), 'Content-Type html');
  check((res.headers.get('x-elms-original-url') ?? '') === `${fixture.url}/etis.html`, 'заголовок X-ELMS-Original-Url');
  await res.text();

  res = await fetch(`${base}/stu_et.show_etis~~q_p_id_x3D1.html`);
  const page1 = await res.text();
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'HIT', 'локальное имя ~~q_ → HIT');
  check(page1.includes('Страница 1'), 'содержимое страницы 1');

  res = await fetch(`${base}/style.css`);
  check((res.headers.get('content-type') ?? '').startsWith('text/css'), 'Content-Type css');
  await res.text();

  res = await fetch(`${base}/etis.html`, { method: 'HEAD' });
  check(res.status === 200 && (await res.text()) === '', 'HEAD без тела');

  // --- 3. Proxy: Cache Miss → источник ----------------------------------------
  console.log('\n[3] прокси: cache miss');
  res = await fetch(`${base}/dynamic.html?p_id=9`);
  const dynBody = await res.text();
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'MISS-FILLED', 'динамическая страница → MISS-FILLED');
  check(dynBody.includes('DYNAMIC-9'), 'содержимое динамической страницы');
  const dynRec = db.getByOriginalUrl(`${fixture.url}/dynamic.html?p_id=9`);
  check(!!dynRec && storage.exists(dynRec.localPath), 'динамическая страница закэширована на диск');
  check(dynBody.includes('href="/plain.html"'), 'proxy-перезапись: same-origin ссылка origin-shaped');

  res = await fetch(`${base}/dynamic.html?p_id=9`);
  check(res.headers.get('x-elms-cache') === 'HIT', 'повторный запрос → HIT');
  await res.text();

  check(!!dynRec, 'динамическая страница закэширована на диск');
  if (dynRec) {
    res = await fetch(`${base}/${dynRec.localPath}`);
    check(res.status === 200 && res.headers.get('x-elms-cache') === 'HIT', 'локальное имя новой страницы → HIT');
    await res.text();
  }

  // --- 4. Прозрачный POST ------------------------------------------------------
  console.log('\n[4] прозрачный POST');
  res = await fetch(`${base}/submit`, { method: 'POST', body: 'hello-etis' });
  const posted = await res.text();
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'BYPASS', 'POST → BYPASS');
  check(posted === 'posted:hello-etis', 'тело POST доставлено источнику');

  // --- 5. API редактирования ----------------------------------------------------
  console.log('\n[5] API редактирования');
  res = await fetch(`${base}/api/list`);
  check(res.status === 200 && ((await res.json()) as { items: unknown[] }).items.length >= 8, 'GET /api/list');
  res = await fetch(`${base}/api/map`);
  check(res.status === 200, 'GET /api/map');
  res = await fetch(`${base}/api/edit/etis.html`);
  const editGet = (await res.json()) as { content?: string };
  check(res.status === 200 && (editGet.content ?? '').includes('ETIS'), 'GET /api/edit/etis.html');

  res = await fetch(`${base}/api/edit/etis.html`, { method: 'PUT', body: '<!DOCTYPE html><p>EDITED-BY-API</p>' });
  check(res.status === 200 && ((await res.json()) as { record: { status: string } }).record.status === 'edited', 'PUT → status edited');

  res = await fetch(`${base}/etis.html`);
  const afterEdit = await res.text();
  check(afterEdit.includes('EDITED-BY-API'), 'прокси отдаёт отредактированный контент');

  res = await fetch(`${base}/api/edit/logo.png`);
  check(res.status === 415, 'GET бинарного файла без base64 → 415');
  res = await fetch(`${base}/api/edit/logo.png?encoding=base64`);
  check(res.status === 200 && typeof ((await res.json()) as { contentBase64?: string }).contentBase64 === 'string', 'GET бинарного c base64');
  res = await fetch(`${base}/api/edit/logo.png`, { method: 'PUT', body: 'x' });
  check(res.status === 409, 'PUT бинарного → 409');
  res = await fetch(`${base}/api/edit/..%2F..%2Fetc%2Fpasswd`);
  check(res.status === 404 || res.status === 400, 'path traversal отклонён');

  // --- 6. Hot reload ------------------------------------------------------------
  console.log('\n[6] hot reload (внешнее изменение файла)');
  const plain = db.getByOriginalUrl(`${fixture.url}/plain.html`);
  check(!!plain && plain.status !== 'edited', 'plain.html ещё не edited');
  if (plain) {
    await sleep(1500); // выходим за окно SELF_WRITE_GRACE, чтобы правка считалась внешней
    fs.writeFileSync(storage.resolve(plain.localPath), '<!DOCTYPE html><p>PLAIN-HOTRELOAD</p>');
    await sleep(700); // debounce watcher'а
    const updated = db.getByOriginalUrl(`${fixture.url}/plain.html`);
    check(updated?.status === 'edited' && updated.editedAt !== null, 'watcher пометил запись edited');
    res = await fetch(`${base}/plain.html`);
    check((await res.text()).includes('PLAIN-HOTRELOAD'), 'прокси отдаёт новую версию файла');
  }

  // --- 7. Офлайн-режим -------------------------------------------------------------
  console.log('\n[7] источник недоступен (офлайн)');
  await fixture.stop();

  res = await fetch(`${base}/etis.html`);
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'HIT', 'офлайн: закэшированное отдаётся');
  await res.text();
  res = await fetch(`${base}/dynamic.html?p_id=9`);
  check(res.status === 200, 'офлайн: страница из miss-кэша отдаётся');
  await res.text();
  res = await fetch(`${base}/never-cached.html`);
  check(res.status === 503 && res.headers.get('x-elms-cache') === 'ORIGIN-ERROR', 'офлайн: неизвестная страница → 503');
  await res.text();

  // --- 8. STALE fallback --------------------------------------------------------------
  console.log('\n[8] устаревшая копия и fallback');
  const raw = new Database(cfg.dbFile);
  raw.prepare("UPDATE resources SET last_fetched_at = ? WHERE local_path = 'plain.html'").run(Date.now() - 10 * 3_600_000);
  raw.close();
  res = await fetch(`${base}/plain.html`);
  const errBody = await res.text();
  check(res.status === 503, 'устаревшая копия + мёртвый источник → 503');
  check(errBody.includes('elms_fallback=1'), '503 содержит ссылку на локальную версию');

  res = await fetch(`${base}/plain.html?elms_fallback=1`);
  const fallbackBody = await res.text();
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'STALE-FALLBACK', '?elms_fallback=1 → старая версия');
  check(fallbackBody.includes('PLAIN-HOTRELOAD'), 'fallback отдаёт последнее локальное содержимое');

  // --- 9. Синхронизация ------------------------------------------------------------------
  console.log('\n[9] синхронизация');
  await fixture.start();
  // etis отредактирован через API в п.5 → должен быть защищён
  const sync1 = await syncResources(cfg, db, storage, { ttlMs: 0 }); // force-старое всё
  check(sync1.skippedEdited >= 2, 'edited-ресурсы пропущены (etis + plain)');
  check(sync1.revalidated + sync1.updated >= 6, 'остальные ревалидированы/обновлены');

  // revert отредактированного
  res = await fetch(`${base}/api/edit/plain.html/revert`, { method: 'POST' });
  const reverted = (await res.json()) as { record?: { status: string } };
  check(res.status === 200 && reverted.record?.status === 'ok', 'revert: перекачка из источника, статус ok');
  res = await fetch(`${base}/plain.html`);
  check((await res.text()).includes('PLAIN-ORIGINAL'), 'revert вернул исходное содержимое');
  res = await fetch(`${base}/api/edit/etis.html/revert`, { method: 'POST' });
  check(res.status === 200, 'revert etis.html после API-правок раздела 5');

  // --- 10. Правила подстановок (локальный serve-time слой) --------------------
  console.log('\n[10] правила подстановок');
  const p1Url = `${base}/stu_et.show_etis~~q_p_id_x3D1.html`;
  let p1 = await (await fetch(p1Url)).text();
  check(p1.includes('Дальше') && p1.includes('Физика') && p1.includes('12'), 'до правил: страница 1 в оригинале');

  async function makeRule(body: unknown): Promise<number | null> {
    const r = await fetch(`${base}/api/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = (await r.json()) as { record?: { id: number }; error?: { message?: string } };
    return r.status === 201 && j.record ? j.record.id : null;
  }

  const idReplace = await makeRule({ kind: 'replace_text', name: 'тест-замена', scope: 'stu_et.show_etis', find: 'Дальше', replace: 'NEXT', onlyTables: false });
  check(idReplace !== null, 'POST /api/overrides: replace_text создан');

  res = await fetch(p1Url);
  p1 = await res.text();
  check(p1.includes('NEXT') && !p1.includes('Дальше'), 'replace_text применился при отдаче');
  check((res.headers.get('x-elms-overrides') ?? '0') !== '0', 'заголовок X-ELMS-Overrides присутствует');

  const p2 = await (await fetch(`${base}/stu_et.show_etis~~q_p_id_x3D2.html`)).text();
  check(p2.includes('конец цепочки'), 'правило не сломало соседнюю страницу');

  const etisBody = await (await fetch(`${base}/etis.html`)).text();
  check(etisBody.includes('Оценки') && !etisBody.includes('NEXT'), 'scope: на странице вне scope правило не действует');

  const idRow = await makeRule({ kind: 'replace_in_row', name: 'часы физики', scope: 'stu_et.show_etis', rowContains: 'Физика', find: '12', replace: '4' });
  check(idRow !== null, 'replace_in_row создан');
  p1 = await (await fetch(p1Url)).text();
  check(p1.includes('Физика') && p1.includes('4') && !p1.includes('12'), 'replace_in_row: заменено только в нужной строке');

  const idHide = await makeRule({ kind: 'hide_row', name: 'скрыть Н', scope: 'stu_et.show_etis', rowContains: 'Н' });
  check(idHide !== null, 'hide_row создан');
  p1 = await (await fetch(p1Url)).text();
  check(!p1.includes('Физика') && p1.includes('Матан'), 'hide_row: строка с «Н» скрыта целиком, соседняя на месте');

  // выключить правило → страница мгновенно «как была»
  const ruleNow = (await (await fetch(`${base}/api/overrides`)).json()) as { items: Array<{ id: number; enabled: boolean; kind: string; hits: number }> };
  const replaceRule = ruleNow.items.find((r) => r.id === idReplace);
  check(!!replaceRule && replaceRule.hits > 0, 'счётчик срабатываний правила растёт');
  res = await fetch(`${base}/api/overrides/${idReplace}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'replace_text', name: 'тест-замена', scope: 'stu_et.show_etis', find: 'Дальше', replace: 'NEXT', onlyTables: false, enabled: false }),
  });
  check(res.status === 200, 'PUT /api/overrides/:id (enabled=false)');
  p1 = await (await fetch(p1Url)).text();
  check(p1.includes('Дальше'), 'выключение правила возвращает оригинал на лету');

  const bad = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'hide_row' }),
  });
  check(bad.status === 400, 'валидация: hide_row без rowContains → 400');

  for (const id of [idReplace, idRow, idHide]) {
    if (id !== null) await fetch(`${base}/api/overrides/${id}`, { method: 'DELETE' });
  }
  const afterDel = await (await fetch(`${base}/api/overrides`)).json() as { items: unknown[] };
  check(afterDel.items.length === 0, 'DELETE правил: список пуст');
  p1 = await (await fetch(p1Url)).text();
  check(p1.includes('Дальше') && p1.includes('Физика') && p1.includes('12'), 'после удаления всех правил страница 1 полностью оригинальная');

  // --- 11. Страницы без расширения и защита кэша от логин-оболочек -------------
  console.log('\n[11] extensionless-страницы и login-защита');

  res = await fetch(`${base}/notebook`);
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'MISS-FILLED', '/notebook (без расширения) → MISS-FILLED');
  await res.text();
  res = await fetch(`${base}/notebook`);
  check(res.headers.get('x-elms-cache') === 'HIT', '/notebook повторно → HIT по original_url');
  await res.text();
  res = await fetch(`${base}/notebook.html`);
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'HIT', '/notebook.html находит запись по local_path (обратный маппинг)');
  const nb = await res.text();
  check(nb.includes('NOTEBOOK-ORIGINAL'), 'содержимое /notebook.html корректное');

  res = await fetch(`${base}/authed`);
  const loginBody = await res.text();
  check(res.status === 200, 'источник отдал форму входа со статусом 200');
  check(res.headers.get('x-elms-warning') === 'login-required; nothing-cached', 'заголовок login-required, ничего не кэшировано');
  check(loginBody.includes('stu.login'), 'форма входа проброшена браузеру как есть');
  check(db.getByOriginalUrl(`${fixture.url}/authed`) === undefined, 'login-страница НЕ сохранилась в БД');

  res = await fetch(`${base}/authed`, { headers: { cookie: 'sess=ok' } });
  check(res.status === 200 && res.headers.get('x-elms-cache') === 'MISS-FILLED', 'с cookie → MISS-FILLED реальным контентом');
  const authed = await res.text();
  check(authed.includes('AUTHED-CONTENT'), 'защищённая страница закэширована');

  // истёкшая сессия при ревалидации не затирает кэш: делаем запись устаревшей
  const raw2 = new Database(cfg.dbFile);
  raw2.prepare("UPDATE resources SET last_fetched_at = ? WHERE local_path = 'authed.html'").run(Date.now() - 10 * 3_600_000);
  raw2.close();
  res = await fetch(`${base}/authed`); // без cookie → источник снова отдаёт логин
  const staleLogin = await res.text();
  check(res.status === 200 && res.headers.get('x-elms-warning') === 'login-required; cached-copy-kept', 'ревалидация логином → предупреждение, кэш сохранён');
  check(staleLogin.includes('stu.login'), 'браузеру показана форма входа');
  const authedRec = db.getByOriginalUrl(`${fixture.url}/authed`);
  check(!!authedRec && storage.exists(authedRec.localPath) && storage.read(authedRec.localPath).toString('utf-8').includes('AUTHED-CONTENT'), 'старый кэш не перезаписан логином');
  res = await fetch(`${base}/authed`, { headers: { cookie: 'sess=ok' } });
  check((await res.text()).includes('AUTHED-CONTENT'), 'после повторного входа контент снова отдаётся');

  // --- 12. Встроенный режим «Пропуски» -----------------------------------------
  console.log('\n[12] режим «Пропуски»');
  // страница /stu.absence закэширована краулером (ссылка в меню etis.html)
  const absUrl = `${base}/stu.absence.html`;
  let abs = await (await fetch(absUrl)).text();
  check(abs.includes('Пропущенные занятия (5)'), 'режим выключен: меню с (5)');
  check(abs.includes('color="red"') && abs.includes('Всего пропущено занятий: 3'), 'режим выключен: красные строки и сводка на месте');

  res = await fetch(`${base}/api/settings`);
  check(((await res.json()) as { absenceMode?: string }).absenceMode === 'off', 'GET /api/settings: по умолчанию off');

  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ absenceMode: 'green' }),
  });
  check(res.status === 200 && ((await res.json()) as { absenceMode?: string }).absenceMode === 'green', 'PUT absenceMode=green');

  res = await fetch(absUrl);
  const ovHeader = res.headers.get('x-elms-overrides');
  abs = await res.text();
  check(ovHeader !== null && Number(ovHeader) > 0, `заголовок X-ELMS-Overrides (${ovHeader})`);
  check(!abs.includes('Пропущенные занятия (5)') && abs.includes('Пропущенные занятия</a>'), 'меню: скобки убраны');
  check(!abs.includes('color="red"'), 'красные строки удалены');
  check(abs.includes('color="green"'), 'зелёная строка осталась');
  check(/<td align="right">1<\/td>/.test(abs), 'оставшаяся строка перенумерована в 1');
  check(abs.includes('Всего пропущено занятий: 1'), '«Всего» пересчитано по зелёным');
  check(abs.includes('Из них по уважительной причине: 1'), '«по уважительной» пересчитано');
  check(!abs.includes('По неуважительной причине'), 'строка «По неуважительной причине» исчезла');

  res = await fetch(`${base}/etis.html`);
  const etisMenu = await res.text();
  check(!etisMenu.includes('Пропущенные занятия (5)') && etisMenu.includes('Пропущенные занятия</a>'), 'меню на главной тоже без скобок');

  // Режим none: все пропуски скрыты, «пропущенных занятий нет»
  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ absenceMode: 'none' }),
  });
  check(res.status === 200 && ((await res.json()) as { absenceMode?: string }).absenceMode === 'none', 'PUT absenceMode=none');

  res = await fetch(absUrl);
  abs = await res.text();
  check(!abs.includes('<table'), 'таблица пропусков удалена целиком');
  check(abs.includes('Пропущенных занятий нет'), 'текст «Пропущенных занятий нет» на месте');
  check(!abs.includes('color="green"') && !abs.includes('color="red"'), 'зелёные и красные строки исчезли');
  check(!abs.includes('Всего пропущено') && !abs.includes('по уважительной причине'), 'строки сводки удалены');
  check(abs.includes('Пропущенные занятия</a>'), 'меню по-прежнему без скобок');

  // Выключение возвращает оригинал
  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ absenceMode: 'off' }),
  });
  check(res.status === 200, 'выключение режима');
  abs = await (await fetch(absUrl)).text();
  check(abs.includes('Пропущенные занятия (5)') && abs.includes('color="red"') && abs.includes('По неуважительной причине: 2'), 'выключено — страница полностью оригинальная');

  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ absenceMode: 'bogus' }),
  });
  check(res.status === 400, 'некорректный режим → 400');

  res = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bogus: 1 }),
  });
  check(res.status === 400, 'неизвестный ключ настроек → 400');

  // --- 13. Встроенный слой «Оценки» ----------------------------------------------
  console.log('\n[13] слой «Оценки»');
  const signsUrl = `${base}/stu.signs.html`;
  let signs = await (await fetch(signsUrl)).text();
  check(signs.includes('<font color="green">5</font>') && signs.includes('зачет'), 'оригинал: оценки на месте (5, зачет)');
  check(signs.includes('>27<'), 'оригинал: decoy-строка (текущая оценка без font) на месте');

  // правило с частью названия дисциплины в нижнем регистре — регистр не важен
  res = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, kind: 'grade', name: 'Оценка: биология', rowContains: 'биология', replace: '4' }),
  });
  const gradeRule = ((await res.json()) as { record?: { id: number } }).record;
  check(res.status === 201 && !!gradeRule, 'POST kind=grade создан');

  res = await fetch(signsUrl);
  const grHeader = res.headers.get('x-elms-overrides');
  signs = await res.text();
  check(grHeader !== null && Number(grHeader) >= 1, `заголовок X-ELMS-Overrides (${grHeader})`);
  check(/Биология \[СПО, 9 кл\]<\/td><td align="center"><font color="green">4<\/font>/.test(signs), 'оценка Биологии заменена 5 → 4, цвет зелёный сохранён');
  check(signs.includes('>зачет<') && signs.includes('Физическая культура'), 'зачет не тронут');
  check(signs.includes('>27<'), 'decoy-строка (без <font> в ячейке оценки) не тронута');
  check(/География \[СПО, 9 кл\]<\/td><td align="center"><font color="green">4<\/font>/.test(signs), 'География не тронута');
  check(signs.includes('>30.04.2026<'), 'даты не тронуты');

  res = await fetch(`${base}/api/overrides`);
  const gradeHits = ((await res.json()) as { items: Array<{ id: number; hits: number }> }).items
    .find((r) => r.id === gradeRule?.id);
  check(!!gradeHits && gradeHits.hits >= 1, 'счётчик hits у grade-правила растёт');

  res = await fetch(`${base}/api/overrides/${gradeRule?.id}`, { method: 'DELETE' });
  check(res.status === 204, 'DELETE grade-правила');
  signs = await (await fetch(signsUrl)).text();
  check(signs.includes('<font color="green">5</font>'), 'после удаления правила оценка вернулась к оригиналу');

  res = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, kind: 'grade', name: 'x', rowContains: 'Биология', replace: '' }),
  });
  check(res.status === 400, 'валидация: grade без новой оценки → 400');

  // --- 14. Слой «Оценки в семестре» (kind='score') -------------------------------
  console.log('\n[14] слой «Оценки в семестре»');
  const curUrl = `${base}/stu.current.html`;
  let cur = await (await fetch(curUrl)).text();
  check(cur.includes('>27</span>') && cur.includes('<h3>История [СПО]</h3>'), 'оригинал: span 27 и вторая дисциплина на месте');

  res = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, kind: 'score', name: 'Балл: тема 1.1', rowContains: 'Тема 1.1 Произношение звуков.', replace: '30' }),
  });
  const scoreRule = ((await res.json()) as { record?: { id: number } }).record;
  check(res.status === 201 && !!scoreRule, 'POST kind=score создан');

  res = await fetch(curUrl);
  cur = await res.text();
  check(res.headers.get('x-elms-overrides') !== null, 'заголовок X-ELMS-Overrides присутствует');
  check(/Тема 1\.1[\s\S]*?<span style="border-bottom:1px dashed;">30<\/span>/.test(cur), 'балл 27 → 30 внутри span, обёртка сохранена');
  check(cur.includes('<td align="center">14</td>'), 'проходной балл не тронут');
  check(cur.includes('<tr><td>Всего:</td><td>49</td><td>100</td></tr>'), 'строка «Всего:» не тронута');

  // пустая ячейка оценки заполняется
  res = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, kind: 'score', name: 'Балл: раздел 1', rowContains: 'Направления развития регионов', replace: '9' }),
  });
  check(res.status === 201, 'score-правило для пустой ячейки создано');
  cur = await (await fetch(curUrl)).text();
  check(/Направления развития регионов[\s\S]*?<td align="center">9<\/td><td align="center">14<\/td>/.test(cur), 'пустая ячейка оценки заполнена баллом 9');
  check(cur.includes('<h3>История [СПО]</h3>'), 'вторая дисциплина присутствует');

  // score-правило не задевает страницу сессионных оценок (та же подстрока отсутствует — проверка через grade-структуру)
  res = await fetch(`${base}/stu.signs.html`);
  signs = await res.text();
  check(signs.includes('<font color="green">5</font>'), 'сессионные оценки не тронуты score-слоем');

  res = await fetch(`${base}/api/overrides/${scoreRule?.id}`, { method: 'DELETE' });
  check(res.status === 204, 'DELETE score-правила');
  cur = await (await fetch(curUrl)).text();
  check(cur.includes('>27</span>'), 'после удаления балл вернулся к оригиналу');

  res = await fetch(`${base}/api/overrides`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, kind: 'score', name: 'x', rowContains: 'Тема', replace: '' }),
  });
  check(res.status === 400, 'валидация: score без балла → 400');

  // --- Итоги ----------------------------------------------------------------------------
  server.closeAllConnections?.();
  server.close();
  dispose();
  await fixture.stop();
  db.close();

  console.log(`\n=========================================================`);
  console.log(`Пройдено проверок: ${passed}; ошибок: ${failures.length}`);
  if (failures.length) {
    console.log('\nОшибки:');
    for (const f of failures) console.log('  —', f);
    process.exitCode = 1;
    console.log(`\nХранилище теста сохранено для отладки: ${TMP}`);
  } else {
    fs.rmSync(TMP, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Критическая ошибка теста:', err);
  // открытые серверы не должны удерживать процесс при падении
  process.exit(1);
});
