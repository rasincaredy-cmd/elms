/**
 * Общий конвейер сохранения ресурса, полученного от источника.
 * Единственная точка, где файл на диске и запись в БД меняются вместе.
 *
 * Используется краулером (rewriteNow=false — сырые байты, ссылки перепишет
 * второй проход), прокси и синхронизацией (rewriteNow='proxy' — сразу
 * origin-shaped перезапись). Возвращённая запись — источник истины.
 */

import type { ElmsConfig } from './config.js';
import { decodeBody, isTextKind } from './charset.js';
import { ElmsDb } from './db.js';
import type { ContentKind, ResourceRecord, UpstreamResponse } from './types.js';
import { extFor, kindFromContentType, localPathFor } from './urls.js';
import { rewriteCss, rewriteHtml } from './rewrite.js';
import { Storage } from './storage.js';

export interface SaveOptions {
  /** Немедленно переписать ссылки в proxy-режиме; false — сохранить сырые байты. */
  rewriteNow?: false | 'proxy';
}

export function saveResource(
  cfg: ElmsConfig,
  db: ElmsDb,
  storage: Storage,
  originalUrl: string,
  res: UpstreamResponse,
  opts: SaveOptions = {}
): ResourceRecord {
  const contentType = (res.headers.get('content-type') ?? 'application/octet-stream').trim();
  const kind: ContentKind = kindFromContentType(contentType);
  const existing = db.getByOriginalUrl(originalUrl);
  const preferred = localPathFor(originalUrl, extFor(originalUrl, contentType));
  const localPath = existing?.localPath ?? db.allocateLocalPath(originalUrl, preferred);

  let body: Buffer;
  let finalContentType = contentType;
  let rewrittenAt: number | null = null;

  if (opts.rewriteNow === 'proxy' && (kind === 'html' || kind === 'css')) {
    const text = decodeBody(res.body, contentType);
    const rewritten =
      kind === 'html'
        ? rewriteHtml(text, originalUrl, cfg, 'proxy')
        : rewriteCss(text, originalUrl, cfg, 'proxy');
    body = Buffer.from(rewritten, 'utf-8');
    // после перезаписи контент — UTF-8, независимо от исходной кодировки ETIS
    const baseCt = contentType.split(';')[0].trim() || 'text/css';
    finalContentType = `${baseCt}; charset=utf-8`;
    rewrittenAt = Date.now();
  } else {
    body = res.body;
  }

  storage.save(localPath, body);
  const lastModifiedHeader = res.headers.get('last-modified');
  const lastModifiedRemote = lastModifiedHeader ? Date.parse(lastModifiedHeader) || null : null;

  const record = db.upsert({
    originalUrl,
    localPath,
    contentType: finalContentType,
    kind,
    status: 'ok',
    isEditable: isTextKind(kind),
    bytes: body.length,
    etag: res.headers.get('etag'),
    lastModifiedRemote,
    lastFetchedAt: Date.now(),
    rewrittenAt,
    editedAt: null,
  });
  return record;
}
