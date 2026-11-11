/**
 * Кодировки: ETIS исторически отдаёт страницы в windows-1251.
 * Переписываемый контент декодируется по charset из Content-Type,
 * а после перезаписи ссылок сохраняется и отдаётся как UTF-8.
 */

import type { ContentKind } from './types.js';

export function parseCharset(contentType: string | null | undefined): string {
  const m = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType ?? '');
  return (m?.[1] ?? 'utf-8').toLowerCase();
}

/** Декодирует тело по charset; при неизвестной кодировке — как UTF-8. */
export function decodeBody(body: Buffer, contentType: string | null | undefined): string {
  const charset = parseCharset(contentType);
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

/** Текстовые kind'ы: их можно декодировать, переписывать и редактировать. */
export function isTextKind(kind: ContentKind): boolean {
  return kind === 'html' || kind === 'css' || kind === 'js' || kind === 'json' || kind === 'text';
}

/** Content-Type для отдачи: тексты всегда с явным charset=utf-8 после перезаписи. */
export function serveContentType(kind: ContentKind, contentType: string): string {
  if (isTextKind(kind) && !/charset/i.test(contentType)) {
    return `${contentType}; charset=utf-8`;
  }
  return contentType;
}
