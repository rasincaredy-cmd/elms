/**
 * Извлечение и перезапись ссылок в HTML/CSS.
 *
 * Два режима (контракт):
 *
 *   mode='mirror' — для статического зеркала (Фаза 1): каждая in-scope ссылка
 *     заменяется на локальное имя из карты (Map<originalUrl, localPath>);
 *     неизвестные in-scope ссылки получают детерминированное имя urls.localPathFor.
 *     Внешние ссылки (другой хост) остаются как есть; same-origin вне scope —
 *     остаются абсолютным путём /path?query (прокси их понимает).
 *
 *   mode='proxy' — для страниц, закэшированных прокси в рантайме (Фаза 3):
 *     все same-origin ссылки нормализуются к «origin-shaped» абсолютному пути
 *     /pls/stu_cus_et/...?p_id=5 — такой запрос прокси всегда разрешит
 *     (кэш или fetch). Никакого угадывания типов не требуется.
 *
 * Оригинальные значения сохраняются в data-elms-original для прозрачности.
 */

import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { ElmsConfig } from './config.js';
import { canonicalize, extFor, isInScope, isSameOrigin, kindFromUrlPath, localPathFor } from './urls.js';

/** Карта для mirror-режима: originalUrl → localPath. */
export type MirrorMap = Map<string, string>;

const URL_ATTRS: Array<[string, string]> = [
  ['a', 'href'],
  ['area', 'href'],
  ['link', 'href'],
  ['script', 'src'],
  ['img', 'src'],
  ['source', 'src'],
  ['iframe', 'src'],
];

const SKIP_HREF = /^(javascript:|mailto:|tel:|data:|#)/i;

export interface Link {
  url: string;
  /** Откуда извлечена: страница (обходится дальше) или ресурс (скачивается как есть). */
  role: 'page' | 'resource';
}

/** Все ссылки из HTML (канонизированные, включая внешние — фильтрует вызывающий). */
export function extractLinks(html: string, baseUrl: string): Link[] {
  const $ = cheerio.load(html);
  const out: Link[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined, role: Link['role']) => {
    if (!raw || SKIP_HREF.test(raw.trim())) return;
    const url = canonicalize(raw.trim(), baseUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, role });
  };
  for (const [tag, attr] of URL_ATTRS) {
    $(`${tag}[${attr}]`).each((_, el) => {
      const $el = $(el);
      const role: Link['role'] = tag === 'a' || tag === 'area' || (tag === 'link' && !/stylesheet/i.test($el.attr('rel') ?? '')) || tag === 'iframe'
        ? 'page'
        : 'resource';
      push($el.attr(attr), role);
    });
  }
  // srcset: candidates разделены запятой, URL — первое слово каждой части
  for (const attr of ['srcset', 'data-srcset']) {
    $(`[${attr}]`).each((_, el) => {
      const value = $(el).attr(attr) ?? '';
      for (const part of value.split(',')) {
        const u = part.trim().split(/\s+/)[0];
        if (u) push(u, 'resource');
      }
    });
  }
  // inline <style>
  $('style').each((_, el) => {
    for (const u of extractCssUrls($(el).text())) push(u, 'resource');
  });
  return out;
}

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------

const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const CSS_IMPORT_RE = /@import\s+(['"])([^'"]+)\1/gi;

export function extractCssUrls(css: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(CSS_URL_RE)) out.push(m[2]);
  for (const m of css.matchAll(CSS_IMPORT_RE)) out.push(m[2]);
  return out;
}

export function rewriteCss(css: string, cssBaseUrl: string, cfg: ElmsConfig, mode: 'mirror' | 'proxy', map?: MirrorMap): string {
  const mapUrl = (raw: string): string => {
    const url = canonicalize(raw.trim(), cssBaseUrl);
    if (!url) return raw;
    return linkReplacement(url, cfg, mode, map) ?? raw;
  };
  return css
    .replace(CSS_URL_RE, (full, quote: string, url: string) => `url(${quote}${mapUrl(url)}${quote})`)
    .replace(CSS_IMPORT_RE, (full, quote: string, url: string) => `@import ${quote}${mapUrl(url)}${quote}`);
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function linkReplacement(absUrl: string, cfg: ElmsConfig, mode: 'mirror' | 'proxy', map?: MirrorMap): string | null {
  if (!/^https?:/i.test(absUrl)) return null;
  const u = new URL(absUrl);
  if (!isSameOrigin(absUrl, cfg.origin)) return null; // внешние — не трогаем
  if (mode === 'proxy' || !isInScope(absUrl, cfg.origin, cfg.scopePaths)) {
    // origin-shaped: путь+query от корня — прокси разрешит всегда
    return u.pathname + (u.search && u.search !== '?' ? u.search : '');
  }
  // mirror: локальное имя из карты (или детерминированное, с угадыванием типа)
  const canonical = canonicalize(absUrl) as string;
  const known = map?.get(canonical);
  if (known) return '/' + known;
  const kind = kindFromUrlPath(u.pathname) ?? 'html';
  const ext = kind === 'html' ? '.html' : extFor(absUrl, mimeForKind(kind));
  return '/' + localPathFor(canonical, ext);
}

function mimeForKind(kind: string): string {
  switch (kind) {
    case 'html': return 'text/html';
    case 'css': return 'text/css';
    case 'js': return 'application/javascript';
    case 'json': return 'application/json';
    case 'image': return 'image/*';
    default: return '';
  }
}

/** Перезапись HTML. Возвращает новый HTML-документ (UTF-8 строка). */
export function rewriteHtml(html: string, pageBaseUrl: string, cfg: ElmsConfig, mode: 'mirror' | 'proxy', map?: MirrorMap): string {
  const $ = cheerio.load(html);

  const replaceAttr = (el: AnyNode, attr: string): void => {
    const $el = $(el);
    const raw = $el.attr(attr);
    if (!raw || SKIP_HREF.test(raw.trim())) return;
    const url = canonicalize(raw.trim(), pageBaseUrl);
    if (!url) return;
    const replacement = linkReplacement(url, cfg, mode, map);
    if (!replacement || replacement === raw.trim()) return;
    $el.attr(`data-elms-original`, raw.trim());
    $el.attr(attr, replacement);
  };

  for (const [tag, attr] of URL_ATTRS) {
    $(`${tag}[${attr}]`).each((_, el) => replaceAttr(el, attr));
  }

  for (const attr of ['srcset', 'data-srcset']) {
    $(`[${attr}]`).each((_, el) => {
      const $el = $(el);
      const value = $el.attr(attr) ?? '';
      const parts = value.split(',').map((part) => {
        const tokens = part.trim().split(/\s+/);
        if (!tokens[0]) return part;
        const url = canonicalize(tokens[0], pageBaseUrl);
        const replacement = url ? linkReplacement(url, cfg, mode, map) : null;
        if (replacement) tokens[0] = replacement;
        return tokens.join(' ');
      });
      $el.attr(attr, parts.join(','));
    });
  }

  $('style').each((_, el) => {
    const $el = $(el);
    $el.text(rewriteCss($el.text(), pageBaseUrl, cfg, mode, map));
  });

  return $.html();
}
