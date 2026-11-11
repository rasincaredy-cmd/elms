/**
 * Маппинг URL → локальное имя файла (и обратно).
 *
 * Детерминированная схема именования, безопасная для Windows/NTFS и для URL
 * (никаких '%' в именах — Express не искажает такие пути при декодировании):
 *
 *   original: https://host/pls/stu_cus_et/stu_et.show_etis?p_id=5
 *   local:    pls/stu_cus_et/stu_et.show_etis~~q_p_id_x3D5.html
 *
 * Правила:
 *   - путь сохраняется как есть; сегменты из безопасного набора [A-Za-z0-9._-]
 *     остаются, остальные символы кодируются UTF-8 байтами в виде `_xHH`;
 *   - query-строка приписывается к последнему сегменту после маркера `~~q_`
 *     (внутри query безопасен только [A-Za-z0-9._-], поэтому маркер однозначен);
 *   - расширение добавляется по фактическому Content-Type (`.html` для страниц
 *     без расширения в пути);
 *   - БД — авторитетный источник карты; обратное декодирование ниже —
 *     детерминированный fallback для запросов, которых ещё нет в БД.
 */

import type { ContentKind } from './types.js';

// ---------------------------------------------------------------------------
// Канонизация URL
// ---------------------------------------------------------------------------

/** Канонический вид: origin + pathname + search (без hash, без пустого '?'). */
export function canonicalize(url: string, base?: string): string | null {
  let u: URL;
  try {
    u = base ? new URL(url, base) : new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const search = u.search === '?' ? '' : u.search;
  return u.origin + u.pathname + search;
}

/** Ссылка для продолжения обхода: тот же хост. */
export function isSameOrigin(url: string, origin: string): boolean {
  return url.startsWith(origin + '/') || url === origin;
}

/** Ссылка входит в область зеркалирования: тот же хост и путь под одним из scopePaths. */
export function isInScope(url: string, origin: string, scopePaths: string[]): boolean {
  if (!isSameOrigin(url, origin)) return false;
  const p = url.slice(origin.length);
  return scopePaths.some((scope) => p === scope || p.startsWith(scope.endsWith('/') ? scope : scope + '/'));
}

// ---------------------------------------------------------------------------
// Content-Type ↔ kind ↔ расширение
// ---------------------------------------------------------------------------

const FIXED_EXT: Array<[RegExp, ContentKind, string]> = [
  [/^text\/html/i, 'html', '.html'],
  [/^application\/xhtml\+xml/i, 'html', '.html'],
  [/^text\/css/i, 'css', '.css'],
  [/javascript|ecmascript/i, 'js', '.js'],
  [/^application\/json/i, 'json', '.json'],
  [/^text\/plain/i, 'text', '.txt'],
];

const SUBTYPE_EXT: Record<string, string> = {
  png: '.png', jpeg: '.jpg', jpg: '.jpg', gif: '.gif', webp: '.webp', avif: '.avif',
  bmp: '.bmp', svg: '.svg', 'svg+xml': '.svg', 'x-icon': '.ico', 'vnd.microsoft.icon': '.ico',
  woff: '.woff', woff2: '.woff2', ttf: '.ttf', otf: '.otf', eot: '.eot',
};

export const EXT_KIND: Record<string, ContentKind> = {
  '.html': 'html', '.htm': 'html', '.xhtml': 'html',
  '.css': 'css',
  '.js': 'js', '.mjs': 'js', '.cjs': 'js',
  '.json': 'json',
  '.txt': 'text', '.md': 'text', '.text': 'text',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image',
  '.avif': 'image', '.bmp': 'image', '.svg': 'image', '.ico': 'image',
  '.woff': 'font', '.woff2': 'font', '.ttf': 'font', '.otf': 'font', '.eot': 'font',
};

export function kindFromContentType(contentType: string | null | undefined): ContentKind {
  if (!contentType) return 'other';
  const ct = contentType.split(';')[0].trim().toLowerCase();
  for (const [re, kind] of FIXED_EXT) if (re.test(ct)) return kind;
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('font/') || ct.startsWith('application/font-')) return 'font';
  if (ct.startsWith('text/')) return 'text';
  return 'other';
}

export function kindFromUrlPath(urlPath: string): ContentKind | null {
  const ext = pathExt(urlPath);
  return ext ? EXT_KIND[ext.toLowerCase()] ?? null : null;
}

export function pathExt(urlPath: string): string {
  const last = urlPath.split('/').pop() ?? '';
  const dot = last.lastIndexOf('.');
  if (dot <= 0 || dot === last.length - 1) return '';
  return last.slice(dot).toLowerCase();
}

/**
 * Какое расширение дать локальному файлу.
 * Если в URL уже стоит расширение того же kind — сохраняем его,
 * иначе берём каноническое расширение kind'а ('' — оставить без расширения).
 */
export function extFor(url: string, contentType: string | null | undefined): string {
  const kind = kindFromContentType(contentType);
  const urlExt = pathExt(new URL(url).pathname);
  if (urlExt && (EXT_KIND[urlExt] ?? null) === kind) return urlExt;
  for (const [re, , ext] of FIXED_EXT) if (re.test(contentType ?? '')) return ext;
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const subtype = ct.includes('/') ? ct.split('/')[1] : '';
  if (subtype && SUBTYPE_EXT[subtype]) return SUBTYPE_EXT[subtype];
  return urlExt || '';
}

// ---------------------------------------------------------------------------
// Кодирование сегментов (безопасно для Windows и URL)
// ---------------------------------------------------------------------------

const SAFE = /^[A-Za-z0-9._-]+$/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** FNV-1a 32 бит → 8 hex-символов. */
export function hash8(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function encodeSegment(segment: string): string {
  if (segment === '' || segment === '.' || segment === '..') return '_' + segment;
  let out = '';
  for (const ch of segment) {
    if (SAFE.test(ch)) {
      out += ch;
    } else {
      for (const byte of Buffer.from(ch, 'utf8')) out += '_x' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  if (WIN_RESERVED.test(out)) out = '_' + out;
  if (out.length > 120) out = out.slice(0, 100) + '_h' + hash8(segment);
  return out;
}

/** Обратное преобразование `_xHH`-последовательностей. */
export function decodeSegment(segment: string): string {
  return segment.replace(/(?:_x[0-9A-Fa-f]{2})+/g, (run) => {
    const hex = run.replace(/_x/g, '');
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.substr(i * 2, 2), 16);
    return Buffer.from(bytes).toString('utf8');
  });
}

// ---------------------------------------------------------------------------
// Локальный путь
// ---------------------------------------------------------------------------

export const QUERY_MARKER = '~~q_';

/**
 * Детерминированное локальное имя для URL.
 * Коллизии (разные URL → одинаковое имя) НЕ решаются здесь: вызывающий код
 * (Persistence) при конфликте добавляет суффикс `-h<hash8(url)>`.
 */
export function localPathFor(url: string, ext: string): string {
  const u = new URL(url);
  const segs = u.pathname.split('/').filter((s) => s !== '').map(encodeSegment);
  let last = segs.length ? (segs.pop() as string) : 'index';
  if (u.search && u.search.length > 1) {
    // Внутри query безопасен только узкий набор: маркер `~~q_` остаётся однозначным.
    let q = '';
    for (const ch of u.search.slice(1)) {
      if (/[A-Za-z0-9._-]/.test(ch)) {
        q += ch;
      } else {
        for (const byte of Buffer.from(ch, 'utf8')) q += '_x' + byte.toString(16).toUpperCase().padStart(2, '0');
      }
    }
    last += QUERY_MARKER + q;
  }
  if (ext) {
    if (!last.endsWith(ext)) last += ext;
  }
  return [...segs, last].join('/');
}

export interface ParsedLocalPath {
  /** Кандидаты исходного пути (с расширением и без — ext мог быть добавлен по Content-Type). */
  pathCandidates: string[];
  /** Декодированная query-строка без ведущего '?', либо null. */
  query: string | null;
}

/**
 * Обратное декодирование локального пути: какие исходные URL могли ему соответствовать.
 * Возвращает кандидатов в порядке приоритета; БД важнее этой эвристики.
 */
export function parseLocalPath(localPath: string): ParsedLocalPath {
  let p = localPath.replace(/^\/+/, '');
  const segs = p.split('/');
  let last = segs.pop() ?? '';
  let query: string | null = null;
  const qi = last.indexOf(QUERY_MARKER);
  if (qi >= 0) {
    // localPathFor дописывает расширение ПОСЛЕ query-маркера — отделяем его
    let tail = last.slice(qi + QUERY_MARKER.length);
    const tailExt = pathExt(tail);
    if (tailExt && EXT_KIND[tailExt.toLowerCase()]) tail = tail.slice(0, -tailExt.length);
    query = decodeSegment(tail);
    last = last.slice(0, qi);
  }
  segs.push(last);
  const decodedPath = '/' + segs.map(decodeSegment).filter((s) => s !== '').join('/');
  const candidates = [decodedPath];
  const ext = pathExt(decodedPath);
  if (ext && EXT_KIND[ext] && decodedPath.length > ext.length) {
    const stripped = decodedPath.slice(0, -ext.length);
    if (stripped && !candidates.includes(stripped)) candidates.push(stripped);
  }
  return { pathCandidates: candidates, query };
}
