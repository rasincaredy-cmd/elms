/**
 * HTTP-клиент к исходному ETIS. Использует встроенный fetch (undici) —
 * без внешних зависимостей; gzip/br расжимаются автоматически.
 *
 * Контракт:
 *   - редиректы НЕ следуются автоматически (manual): вызывающий сам решает,
 *     как реагировать (краулер ставит цель в очередь, прокси — пробрасывает 3xx);
 *   - conditional GET поддерживается через ETag / Last-Modified;
 *   - тело читается с ограничением maxBytes;
 *   - сетевые ошибки/таймаут бросаются как UpstreamError (code: network|timeout|too_large).
 */

import type { UpstreamResponse } from './types.js';

export type UpstreamErrorCode = 'network' | 'timeout' | 'too_large';

export class UpstreamError extends Error {
  readonly code: UpstreamErrorCode;
  constructor(code: UpstreamErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export interface FetchOptions {
  cookie?: string;
  /** Заголовки условного запроса (304 → статус 304 с пустым телом). */
  conditional?: { etag?: string | null; lastModifiedRemote?: number | null };
  timeoutMs?: number;
  maxBytes?: number;
  /** Дополнительные заголовки (например, Cookie от браузера через прокси). */
  headers?: Record<string, string>;
}

async function readBody(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new UpstreamError('too_large', `Тело ответа превышает ${maxBytes} байт`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function fetchUpstream(url: string, opts: FetchOptions = {}): Promise<UpstreamResponse> {
  const headers: Record<string, string> = {
    'User-Agent': 'ELMS-LocalMirror/1.0 (+personal caching proxy for student.psu.ru)',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru,en;q=0.9',
    ...opts.headers,
  };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.conditional?.etag) headers['If-None-Match'] = opts.conditional.etag;
  if (opts.conditional?.lastModifiedRemote) {
    headers['If-Modified-Since'] = new Date(opts.conditional.lastModifiedRemote).toUTCString();
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
  } catch (err) {
    const cause = err as Error & { name?: string };
    if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') {
      throw new UpstreamError('timeout', `Таймаут запроса к ${url}`, { cause });
    }
    throw new UpstreamError('network', `Сеть недоступна: ${url} (${cause?.message ?? 'unknown'})`, { cause });
  }

  const body = await readBody(res, opts.maxBytes ?? 15 * 1024 * 1024);
  return { status: res.status, headers: res.headers, body };
}

/** Список Set-Cookie из ответа (undici: Headers.getSetCookie). */
export function getSetCookies(headers: Headers): string[] {
  const anyHeaders = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') return anyHeaders.getSetCookie();
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}
