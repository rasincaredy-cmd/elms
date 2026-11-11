/**
 * Proxy Server (Фаза 3): локальный высокодоступный слой отдачи.
 *
 * Дерево решений для GET/HEAD:
 *
 *   1. Cache Hit?  (запись в БД по original_url или local_path)
 *      └─ копия свежая (now - last_fetched_at < TTL) → отдаём файл  [X-ELMS-Cache: HIT]
 *   2. Cache Hit, но устарела → условный запрос к ETIS:
 *      ├─ 304 Not Modified → обновляем last_fetched_at, отдаём файл  [REVALIDATED]
 *      ├─ 200 → перезаписываем файл+БД, отдаём новый контент          [UPDATED]
 *      └─ сеть недоступна → 503 со ссылкой на старую версию           [ORIGIN-ERROR]
 *            └─ запрос с ?elms_fallback=1 → отдаём старую копию       [STALE-FALLBACK]
 *   3. Cache Miss → HTTP-запрос к оригинальному ETIS:
 *      ├─ 200 → кэшируем (файл + БД + last_modified_remote) и отдаём  [MISS-FILLED]
 *      └─ ошибка сети → 503                                           [ORIGIN-ERROR]
 *
 * Прочее:
 *   - POST/PUT/DELETE прозрачно форвардятся источнику (не кэшируются)  [BYPASS];
 *   - cookie: можно войти в ETIS прямо через прокси — Set-Cookie источника
 *     перезаписываются на localhost (без Domain/Secure) и пересылаются обратно;
 *   - страницы, закэшированные в рантайме, переписываются в proxy-режиме
 *     (same-origin ссылки → origin-shaped абсолютные пути);
 *   - ?elms_refresh=1 — принудительно перекачать ресурс мимо свежести кэша.
 *
 * Служебные заголовки ответа: X-ELMS-Cache, X-ELMS-Original-Url.
 */

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { transformAbsence } from './absence.js';
import { PROJECT_ROOT, type ElmsConfig } from './config.js';
import { decodeBody, serveContentType } from './charset.js';
import { ElmsDb } from './db.js';
import { createEditorRouter } from './editor.js';
import { fetchUpstream, getSetCookies, UpstreamError } from './fetcher.js';
import { transformCurrentScores, transformGrades } from './grades.js';
import { createLogger } from './logger.js';
import { applyOverrides } from './overrides.js';
import { saveResource } from './persist.js';
import { Storage } from './storage.js';
import type { ResourceRecord, UpstreamResponse } from './types.js';
import { canonicalize, EXT_KIND, parseLocalPath, pathExt, QUERY_MARKER } from './urls.js';

const log = createLogger('proxy');

const INTERNAL_PARAMS = ['elms_fallback', 'elms_refresh'];

/** Форма входа ETIS, отданная под URL другого ресурса (сессия истекла). */
const LOGIN_FORM_RE = /<form[^>]*action=["'][^"']*stu\.login/i;

/** Заголовки источника, которые нельзя копировать в ответ клиенту напрямую. */
const HOP_BY_HOP = new Set([
  'set-cookie', 'content-encoding', 'content-length', 'transfer-encoding',
  'connection', 'keep-alive', 'host', 'proxy-authenticate', 'te', 'trailer', 'upgrade',
]);

export interface ProxyHandle {
  app: Express;
  /** Остановить watcher и освободить ресурсы (кроме db — её закрывает владелец). */
  dispose: () => void;
}

export function createProxyApp(cfg: ElmsConfig, db: ElmsDb, storage: Storage): ProxyHandle {
  const app = express();
  app.disable('x-powered-by');

  // Тело для не-GET запросов (прозрачный форвардинг POST-форм и т.п.)
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.path.startsWith('/api/')) return next();
    return express.raw({ type: () => true, limit: '25mb' })(req, res, next);
  });

  app.use('/api', createEditorRouter(cfg, db, storage));

  // Админ-панель (UI над /api/*)
  const adminHtmlPath = path.join(PROJECT_ROOT, 'assets', 'admin.html');
  app.get('/admin', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(adminHtmlPath, (err) => {
      if (err && !res.headersSent) res.status(500).end('admin.html не найден: ' + adminHtmlPath);
    });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, origin: cfg.origin, stats: db.stats() });
  });

  app.all('*', (req, res) => {
    void handle(req, res).catch((err) => {
      log.error(`внутренняя ошибка на ${req.originalUrl}: ${String(err)}`);
      if (!res.headersSent) res.status(500).json({ error: { code: 'internal', message: String(err) } });
    });
  });

  // Hot reload (Фаза 4): внешние правки файлов немедленно отражаются в БД;
  // контент отдаётся с диска, поэтому следующий запрос увидит новую версию.
  const stopWatch = storage.watch((localPath) => {
    const rec = db.getByLocalPath(localPath) ?? db.findByLocalPathCi(localPath);
    if (rec) {
      db.markEdited(localPath, storage.size(localPath));
      log.info(`hot reload: файл изменён извне, запись обновлена — ${localPath}`);
    }
  });

  return { app, dispose: stopWatch };

  // -------------------------------------------------------------------------

  async function handle(req: Request, res: Response): Promise<void> {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: { code: 'unknown_api', message: `Неизвестный API-метод: ${req.method} ${req.path}` } });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return decisionTree(req, res);
    }
    return forwardTransparent(req, res);
  }

  /** Cookie источника = конфиг + cookie браузера, установленные через прокси. */
  function upstreamCookie(req: Request): string {
    return [cfg.cookie, req.headers.cookie].filter(Boolean).join('; ');
  }

  function baseHeaders(req: Request): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': req.headers['user-agent'] ?? 'ELMS-LocalMirror/1.0',
      Accept: req.headers.accept ?? 'text/html,application/xhtml+xml,*/*;q=0.8',
    };
    if (req.headers['accept-language']) headers['Accept-Language'] = String(req.headers['accept-language']);
    const cookie = upstreamCookie(req);
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  /** Set-Cookie источника → cookie для localhost (без Domain/Secure, Path=/). */
  function relaySetCookies(res: Response, upstream: { headers: Headers }): void {
    for (const sc of getSetCookies(upstream.headers)) {
      const parts = sc
        .split(';')
        .map((p) => p.trim())
        .filter((p) => p && !/^(domain|secure|samesite)=/i.test(p) && !/^path=/i.test(p));
      parts.push('Path=/');
      res.append('Set-Cookie', parts.join('; '));
    }
  }

  function noStore(res: Response): void {
    res.setHeader('Cache-Control', 'no-store');
  }

  function serveRecord(rec: ResourceRecord, req: Request, res: Response, cacheState: string): void {
    let body = storage.read(rec.localPath);
    let contentType = serveContentType(rec.kind, rec.contentType);

    // Локальный слой подстановок (правила + режим «Пропуски»): меняется только
    // ответ, файлы и БД ресурсов не трогаются
    if (rec.kind === 'html') {
      const decoded = decodeBody(body, rec.contentType);
      let html = decoded;
      let totalChanges = 0;

      const rules = db.listOverrides({ enabledOnly: true });
      if (rules.length) {
        const result = applyOverrides(html, rules, { url: rec.originalUrl, localPath: rec.localPath });
        if (result.replacements > 0) {
          html = result.html;
          totalChanges += result.replacements;
          for (const id of result.firedRules) db.bumpOverrideHits(id);
        }
      }

      if (db.getSetting('absenceMode') === 'green' || db.getSetting('absenceMode') === 'none') {
        const mode = db.getSetting('absenceMode') as 'green' | 'none';
        const isAbsence = /stu\.absence/i.test(rec.originalUrl) || /stu\.absence/i.test(rec.localPath);
        const absence = transformAbsence(html, isAbsence, mode);
        if (absence.changes > 0) {
          html = absence.html;
          totalChanges += absence.changes;
        }
      }

      // Слой «Оценки»: правила kind='grade' (служебные kind'ы applyOverrides игнорирует)
      const gradeRules = rules.filter((r) => r.kind === 'grade');
      if (gradeRules.length) {
        const grades = transformGrades(html, gradeRules);
        if (grades.changes > 0) {
          html = grades.html;
          totalChanges += grades.changes;
          for (const id of grades.firedRules) db.bumpOverrideHits(id);
        }
      }

      // Слой «Оценки в семестре»: правила kind='score' (текущие оценки)
      const scoreRules = rules.filter((r) => r.kind === 'score');
      if (scoreRules.length) {
        const scores = transformCurrentScores(html, scoreRules);
        if (scores.changes > 0) {
          html = scores.html;
          totalChanges += scores.changes;
          for (const id of scores.firedRules) db.bumpOverrideHits(id);
        }
      }

      if (totalChanges > 0) {
        body = Buffer.from(html, 'utf-8');
        contentType = (rec.contentType.split(';')[0].trim() || 'text/html') + '; charset=utf-8';
        res.setHeader('X-ELMS-Overrides', String(totalChanges));
      }
    }

    res.status(200);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(body.length));
    res.setHeader('X-ELMS-Cache', cacheState);
    res.setHeader('X-ELMS-Original-Url', rec.originalUrl);
    noStore(res);
    if (req.method === 'HEAD') return void res.end();
    res.end(body);
  }

  function unavailable(rec: ResourceRecord | null, req: Request, res: Response, reason: string): void {
    res.status(503);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-ELMS-Cache', 'ORIGIN-ERROR');
    if (rec) res.setHeader('X-ELMS-Original-Url', rec.originalUrl);
    noStore(res);
    const fallbackHref = rec ? buildHrefWithParam(req, 'elms_fallback', '1') : null;
    const body = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>ELMS: источник недоступен</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto">
<h1>503 — источник недоступен</h1>
<p>ELMS не смог связаться с <code>${cfg.origin}</code>: ${escapeHtml(reason)}.</p>
${
      rec
        ? `<p>Локальная копия этого ресурса есть, но устарела.</p>
<p><a href="${fallbackHref}"><b>Отдать последнюю локальную версию</b></a> <code>?elms_fallback=1</code></p>`
        : '<p>Локальной копии этого адреса нет — запустите <code>npm run crawl</code>.</p>'
    }
<hr><small>ETIS Local Mirror System</small></body></html>`;
    if (req.method === 'HEAD') return void res.end();
    res.end(body);
  }

  function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
  }

  /** Добавить служебный параметр, сохранив остальные query-параметры. */
  function buildHrefWithParam(req: Request, key: string, value: string): string {
    const u = new URL(cfg.origin + req.originalUrl);
    u.searchParams.set(key, value);
    return u.pathname + u.search;
  }

  /** Адрес источника для этого запроса без служебных elms_-параметров. */
  function cleanOriginUrl(req: Request): string {
    const u = new URL(cfg.origin + req.originalUrl);
    for (const p of INTERNAL_PARAMS) u.searchParams.delete(p);
    u.hash = '';
    return canonicalize(u.toString()) as string;
  }

  async function decisionTree(req: Request, res: Response): Promise<void> {
    const cleanUrl = cleanOriginUrl(req);
    const wantFallback = req.query.elms_fallback === '1' || req.query.elms_fallback === 'true';
    const wantRefresh = req.query.elms_refresh === '1' || req.query.elms_refresh === 'true';

    // 1. Cache Hit? — сначала точный original_url, затем local_path из запроса
    // (второй путь важен для страниц без расширения у источника: stu.absence
    // хранится как stu.absence.html, и запрос /stu.absence.html должен найтись)
    const reqLocalPath = req.path.replace(/^\/+/, '');
    let hit: ResourceRecord | undefined = db.getByOriginalUrl(cleanUrl);
    if (!hit) {
      hit = db.getByLocalPath(reqLocalPath) ?? db.findByLocalPathCi(reqLocalPath);
    }
    const hasFile = !!(hit && storage.exists(hit.localPath));
    const fresh = !!(hit && Date.now() - hit.lastFetchedAt < cfg.ttlMs);

    if (hit && hasFile && fresh && !wantRefresh) {
      return serveRecord(hit, req, res, 'HIT');
    }

    if (hit && hasFile) {
      // 2. Устаревшая копия (или принудительный refresh): ревалидация
      try {
        const upstream = await fetchUpstream(hit.originalUrl, {
          cookie: upstreamCookie(req),
          conditional: { etag: hit.etag, lastModifiedRemote: hit.lastModifiedRemote },
          timeoutMs: cfg.requestTimeoutMs,
          maxBytes: cfg.maxBodyBytes,
          headers: baseHeaders(req),
        });
        if (upstream.status === 304) {
          db.touchFetched(hit.id, { etag: upstream.headers.get('etag'), lastModifiedRemote: null });
          return serveRecord(hit, req, res, 'REVALIDATED');
        }
        if (upstream.status === 200) {
          // Сессия истекла: источник вернул страницу входа. НЕ затираем кэш.
          if (looksLikeLogin(upstream) && !hit.originalUrl.includes('stu.login')) {
            log.warn(`источник требует вход для ${hit.originalUrl} — кэш сохранён, отдаю форму входа`);
            res.setHeader('X-ELMS-Warning', 'login-required; cached-copy-kept');
            return relayUpstream(req, res, upstream);
          }
          const updated = saveResource(cfg, db, storage, hit.originalUrl, upstream, { rewriteNow: 'proxy' });
          return serveRecord(updated, req, res, 'UPDATED');
        }
        return relayUpstream(req, res, upstream);
      } catch (err) {
        const reason = err instanceof UpstreamError ? err.message : String(err);
        log.warn(`ревалидация не удалась (${hit.originalUrl}): ${reason}`);
        if (wantFallback) {
          res.setHeader('X-ELMS-Warning', 'serving-stale-copy');
          return serveRecord(hit, req, res, 'STALE-FALLBACK');
        }
        return unavailable(hit, req, res, reason);
      }
    }

    // 3. Cache Miss → к источнику (кандидаты из local-имени или сам путь)
    const candidates = hit
      ? [hit.originalUrl]
      : candidateOriginalUrls(req, cleanUrl);
    let lastUpstream: UpstreamResponse | null = null;
    for (const candidate of candidates) {
      try {
        const upstream = await fetchUpstream(candidate, {
          cookie: upstreamCookie(req),
          timeoutMs: cfg.requestTimeoutMs,
          maxBytes: cfg.maxBodyBytes,
          headers: baseHeaders(req),
        });
        if (upstream.status === 200) {
          // Страница входа под чужим URL не кэшируется (иначе логин «отравит» ресурс)
          if (looksLikeLogin(upstream) && !candidate.includes('stu.login')) {
            log.warn(`источник отвечает формой входа на ${candidate} — не кэширую`);
            res.setHeader('X-ELMS-Warning', 'login-required; nothing-cached');
            return relayUpstream(req, res, upstream);
          }
          const rec = saveResource(cfg, db, storage, candidate, upstream, { rewriteNow: 'proxy' });
          log.info(`cache miss заполнен: ${candidate}`);
          return serveRecord(rec, req, res, 'MISS-FILLED');
        }
        lastUpstream = upstream;
        if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 404) break; // 401/403 и т.п. — дальше не пробуем
      } catch (err) {
        const reason = err instanceof UpstreamError ? err.message : String(err);
        log.warn(`источник недоступен (${candidate}): ${reason}`);
        return unavailable(hit ?? null, req, res, reason);
      }
    }
    if (lastUpstream) return relayUpstream(req, res, lastUpstream);
    return unavailable(hit ?? null, req, res, 'нет кандидатов для запроса');
  }

  /**
   * Из local-имени вида /pls/.../page~~q_p_x3D5.html получаем возможные
   * original URL (с расширением и без — расширение могло быть добавлено
   * по Content-Type). Без маркера — путь источника, плюс вариант без
   * добавленного расширения (stu.absence.html → stu.absence).
   */
  function candidateOriginalUrls(req: Request, cleanUrl: string): string[] {
    const reqLocalPath = req.path.replace(/^\/+/, '');
    if (!reqLocalPath.includes(QUERY_MARKER)) {
      const out = [cleanUrl];
      const ext = pathExt(reqLocalPath);
      if (ext && EXT_KIND[ext] && cleanUrl.length > cfg.origin.length + 1 + ext.length) {
        const stripped = cleanUrl.slice(0, -ext.length);
        if (stripped !== cleanUrl) out.push(stripped);
      }
      return out;
    }
    const parsed = parseLocalPath(reqLocalPath);
    const out: string[] = [];
    for (const path of parsed.pathCandidates) {
      const url = new URL(cfg.origin + path);
      if (parsed.query) url.search = '?' + parsed.query;
      const canonical = canonicalize(url.toString());
      if (canonical) out.push(canonical);
    }
    return out;
  }

  function looksLikeLogin(upstream: UpstreamResponse): boolean {
    if (!/text\/html|xhtml/i.test(upstream.headers.get('content-type') ?? '')) return false;
    return LOGIN_FORM_RE.test(upstream.body.toString('latin1'));
  }

  /** Проброс ответа источника (3xx/4xx/5xx) клиенту как есть. */
  function relayUpstream(req: Request, res: Response, upstream: UpstreamResponse): void {
    res.status(upstream.status);
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name.toLowerCase())) res.setHeader(name, value);
    });
    const body = upstream.body.length ? upstream.body : Buffer.alloc(0);
    res.setHeader('Content-Length', String(body.length));
    relaySetCookies(res, upstream);
    res.setHeader('X-ELMS-Cache', 'ORIGIN');
    noStore(res);
    if (req.method === 'HEAD') return void res.end();
    res.end(body);
  }

  /** POST/PUT/DELETE... — прозрачный форвардинг без кэширования. */
  async function forwardTransparent(req: Request, res: Response): Promise<void> {
    const target = cleanOriginUrl(req);
    const headers: Record<string, string> = baseHeaders(req);
    if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type']);
    const body = Buffer.isBuffer(req.body) && req.body.length ? req.body : undefined;
    try {
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: body as unknown as RequestInit['body'],
        redirect: 'manual',
        signal: AbortSignal.timeout(cfg.requestTimeoutMs),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status);
      upstream.headers.forEach((value, name) => {
        if (!HOP_BY_HOP.has(name.toLowerCase())) res.setHeader(name, value);
      });
      res.setHeader('Content-Length', String(buf.length));
      relaySetCookies(res, upstream);
      res.setHeader('X-ELMS-Cache', 'BYPASS');
      noStore(res);
      res.end(buf);
    } catch (err) {
      const reason = err instanceof UpstreamError ? err.message : String(err);
      log.warn(`форвардинг ${req.method} ${target} не удался: ${reason}`);
      res.status(502);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('X-ELMS-Cache', 'ORIGIN-ERROR');
      res.end(JSON.stringify({ error: { code: 'origin_unreachable', message: reason } }));
    }
  }
}
