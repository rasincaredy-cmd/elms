/**
 * Синхронизация по времени (Фаза 2, «Мозг»).
 *
 * Контракт:
 *   - обходит все записи БД с файлами на диске;
 *   - ресурс «устарел», если now - last_fetched_at > ttlMs
 *     (last_modified_remote источника хранится как метаданные и участвует
 *     в условных запросах If-Modified-Since);
 *   - свежие — пропускаются; локально отредактированные (status='edited') —
 *     защищены от перезаписи, если не передан force;
 *   - устаревшие ревалидируются условным GET: 304 → только метки времени,
 *     200 → файл+БД перезаписываются (proxy-перезапись ссылок);
 *   - отчёт — в storage/sync-report.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ElmsConfig } from './config.js';
import { ElmsDb } from './db.js';
import { fetchUpstream, UpstreamError } from './fetcher.js';
import { createLogger } from './logger.js';
import { saveResource } from './persist.js';
import { Storage } from './storage.js';
import type { SyncReport } from './types.js';

const log = createLogger('sync');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SyncOptions {
  /** Игнорировать TTL и ревалидировать всё. */
  force?: boolean;
  /** Переопределить порог устаревания из конфига. */
  ttlMs?: number;
}

export async function syncResources(
  cfg: ElmsConfig,
  db: ElmsDb,
  storage: Storage,
  opts: SyncOptions = {}
): Promise<SyncReport> {
  const ttl = opts.ttlMs ?? cfg.ttlMs;
  const report: SyncReport = {
    startedAt: Date.now(),
    finishedAt: 0,
    checked: 0,
    skippedFresh: 0,
    skippedEdited: 0,
    revalidated: 0,
    updated: 0,
    errors: [],
  };

  const records = db.list({ limit: 100_000 }).filter((r) => storage.exists(r.localPath));
  for (const rec of records) {
    report.checked++;
    if (rec.status === 'edited' && !opts.force) {
      report.skippedEdited++;
      continue;
    }
    const staleFor = Date.now() - rec.lastFetchedAt;
    if (!opts.force && staleFor < ttl) {
      report.skippedFresh++;
      continue;
    }
    try {
      const upstream = await fetchUpstream(rec.originalUrl, {
        cookie: cfg.cookie,
        conditional: { etag: rec.etag, lastModifiedRemote: rec.lastModifiedRemote },
        timeoutMs: cfg.requestTimeoutMs,
        maxBytes: cfg.maxBodyBytes,
      });
      if (upstream.status === 304) {
        db.touchFetched(rec.id, { etag: upstream.headers.get('etag') });
        report.revalidated++;
        log.debug(`актуально (304): ${rec.originalUrl}`);
      } else if (upstream.status === 200) {
        saveResource(cfg, db, storage, rec.originalUrl, upstream, { rewriteNow: 'proxy' });
        report.updated++;
        log.info(`обновлено: ${rec.originalUrl}`);
      } else if (upstream.status >= 400) {
        // источник временно отдаёт ошибку — не трогаем локальную копию
        report.errors.push({ url: rec.originalUrl, reason: `HTTP ${upstream.status}` });
      }
    } catch (err) {
      const reason = err instanceof UpstreamError ? `${err.code}: ${err.message}` : String(err);
      report.errors.push({ url: rec.originalUrl, reason });
      log.warn(`ошибка синхронизации ${rec.originalUrl}: ${reason}`);
    }
    await sleep(cfg.crawl.delayMs);
  }

  report.finishedAt = Date.now();
  fs.mkdirSync(cfg.storageDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.storageDir, 'sync-report.json'), JSON.stringify(report, null, 2));
  log.info(
    `готово: checked=${report.checked} fresh=${report.skippedFresh} edited=${report.skippedEdited} ` +
      `revalidated=${report.revalidated} updated=${report.updated} errors=${report.errors.length}`
  );
  return report;
}
