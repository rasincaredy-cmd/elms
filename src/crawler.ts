/**
 * Crawler & Indexer (Фаза 1 + Фаза 2).
 *
 * Обход в ширину (BFS) от cfg.startPath:
 *   1. Очередь FIFO; каждый элемент — { url, depth, role }.
 *   2. Редиректы (301/302/303/307/308) не сохраняются, цель ставится в очередь
 *      на той же глубине (в пределах scope).
 *   3. 200: ресурс сохраняется конвейером persist.saveResource (сырые байты),
 *      из HTML/CSS извлекаются ссылки и ставятся в очередь (depth + 1).
 *      Ресурсы (CSS/JS/картинки) — отдельные файлы в общем хранилище.
 *   4. Второй проход: все сохранённые HTML/CSS перезаписываются в mirror-режиме
 *      по полной карте БД (Map<originalUrl, localPath>).
 *
 * Вежливость: пауза delayMs между запросами, лимиты maxPages/maxDepth,
 * внешние ссылки и logout не трогаем. Отчёт — в storage/crawl-report.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ElmsConfig } from './config.js';
import { decodeBody } from './charset.js';
import { ElmsDb } from './db.js';
import { fetchUpstream, UpstreamError } from './fetcher.js';
import { createLogger } from './logger.js';
import { saveResource } from './persist.js';
import { extractCssUrls, extractLinks, rewriteCss, rewriteHtml, type MirrorMap } from './rewrite.js';
import { Storage } from './storage.js';
import type { CrawlReport, UpstreamResponse } from './types.js';
import { canonicalize, isInScope } from './urls.js';

const log = createLogger('crawl');

interface QueueItem {
  url: string;
  depth: number;
  role: 'page' | 'resource';
}

const SKIP_URL_RE = /logout|sign_?out/i;

export interface CrawlOptions {
  /** Не перекачивать ресурсы, локальная копия которых ещё свежа. */
  skipExisting?: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function crawl(
  cfg: ElmsConfig,
  db: ElmsDb,
  storage: Storage,
  overrides?: Partial<ElmsConfig['crawl']>,
  options: CrawlOptions = {}
): Promise<CrawlReport> {
  const settings = { ...cfg.crawl, ...overrides };
  const report: CrawlReport = {
    startedAt: Date.now(),
    finishedAt: 0,
    visited: 0,
    saved: 0,
    pages: 0,
    redirects: 0,
    errors: [],
    skippedFresh: 0,
  };

  const visited = new Set<string>();
  const queue: QueueItem[] = [];
  const enqueue = (url: string, depth: number, role: QueueItem['role']): void => {
    if (visited.has(url)) return;
    if (!isInScope(url, cfg.origin, cfg.scopePaths)) return;
    if (SKIP_URL_RE.test(url)) return;
    visited.add(url);
    queue.push({ url, depth, role });
  };

  const startUrl = canonicalize(cfg.origin + cfg.startPath);
  if (!startUrl) throw new Error(`Некорректный startPath: ${cfg.startPath}`);
  enqueue(startUrl, 0, 'page');

  let authHintShown = false;
  const showAuthHint = (): void => {
    if (authHintShown) return;
    authHintShown = true;
    log.warn('источник ответил редиректом на страницу входа — вероятно, нужна авторизация. Задайте ELMS_COOKIE (см. .env.example)');
  };

  let head = 0;
  while (head < queue.length && report.pages < settings.maxPages) {
    const item = queue[head++];
    report.visited++;

    let res: UpstreamResponse;
    try {
      res = await fetchUpstream(item.url, {
        cookie: cfg.cookie,
        timeoutMs: cfg.requestTimeoutMs,
        maxBytes: cfg.maxBodyBytes,
      });
    } catch (err) {
      const reason = err instanceof UpstreamError ? `${err.code}: ${err.message}` : String(err);
      report.errors.push({ url: item.url, reason });
      log.warn(`ошибка загрузки ${item.url} — ${reason}`);
      continue;
    }
    await sleep(settings.delayMs);

    // Редирект: не сохраняем, следуем цели
    if (res.status >= 300 && res.status < 400) {
      report.redirects++;
      const location = res.headers.get('location');
      const target = location ? canonicalize(location, item.url) : null;
      if (target) {
        if (/login|signin|sign_in/i.test(target)) showAuthHint();
        enqueue(target, item.depth, item.role);
      } else {
        report.errors.push({ url: item.url, reason: `редирект ${res.status} без Location` });
      }
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      showAuthHint();
      report.errors.push({ url: item.url, reason: `HTTP ${res.status} (нет доступа)` });
      continue;
    }
    if (res.status !== 200) {
      report.errors.push({ url: item.url, reason: `HTTP ${res.status}` });
      continue;
    }

    const existing = db.getByOriginalUrl(item.url);
    if (options.skipExisting && existing && storage.exists(existing.localPath) && Date.now() - existing.lastFetchedAt < cfg.ttlMs) {
      report.skippedFresh++;
      log.info(`актуально, пропускаю: ${item.url}`);
    } else {
      saveResource(cfg, db, storage, item.url, res); // rewriteNow=false: сырые байты
      report.saved++;
      log.info(`сохранено (${report.saved}): ${item.url}`);
    }

    const contentType = res.headers.get('content-type') ?? '';
    const isHtml = /text\/html|xhtml/i.test(contentType);
    const isCss = /text\/css/i.test(contentType);
    if (isHtml) {
      report.pages++;
      const html = decodeBody(res.body, contentType);
      for (const link of extractLinks(html, item.url)) {
        // страницы углубляются, ресурсы качаются на той же глубине
        if (link.role === 'page' && item.depth < settings.maxDepth) enqueue(link.url, item.depth + 1, 'page');
        if (link.role === 'resource') enqueue(link.url, item.depth, 'resource');
      }
    } else if (isCss) {
      const css = decodeBody(res.body, contentType);
      for (const raw of extractCssUrls(css)) {
        const url = canonicalize(raw, item.url);
        if (url) enqueue(url, item.depth, 'resource');
      }
    }
  }

  // Второй проход: перезапись ссылок по полной карте (Фаза 1, статическое зеркало)
  const map: MirrorMap = new Map(db.list({ limit: 100000 }).map((r) => [r.originalUrl, r.localPath]));
  const textRecords = db.list({ limit: 100000 }).filter((r) => (r.kind === 'html' || r.kind === 'css') && storage.exists(r.localPath));
  let rewrittenCount = 0;
  for (const rec of textRecords) {
    const source = decodeBody(storage.read(rec.localPath), rec.contentType);
    const rewritten =
      rec.kind === 'html'
        ? rewriteHtml(source, rec.originalUrl, cfg, 'mirror', map)
        : rewriteCss(source, rec.originalUrl, cfg, 'mirror', map);
    if (rewritten !== source) {
      storage.save(rec.localPath, rewritten);
      db.markRewritten(rec.localPath, Buffer.byteLength(rewritten));
      rewrittenCount++;
    }
  }
  log.info(`второй проход: переписано ссылок в ${rewrittenCount} файл(ах)`);

  report.finishedAt = Date.now();
  fs.mkdirSync(cfg.storageDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.storageDir, 'crawl-report.json'), JSON.stringify(report, null, 2));
  log.info(
    `готово: visited=${report.visited} saved=${report.saved} pages=${report.pages} redirects=${report.redirects} errors=${report.errors.length}` +
      (report.skippedFresh ? ` skippedFresh=${report.skippedFresh}` : '')
  );
  return report;
}
