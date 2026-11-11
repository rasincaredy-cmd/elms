/**
 * Движок локальных правил подстановок (serve-time слой).
 *
 * Контракт:
 *   - applyOverrides получает HTML, список правил и контекст страницы;
 *   - возвращает модифицированный HTML, id сработавших правил и счётчик замен;
 *   - файлы на диске и записи ресурсов в БД НЕ изменяются — правится только
 *     ответ клиенту (полностью обратимо: выключил правило — страница как была);
 *   - отдача с правилами помечается заголовком X-ELMS-Overrides (прозрачность).
 *
 * Виды правил:
 *   replace_text    — find → replace во всех текстовых узлах (или только
 *                     внутри <table> при onlyTables);
 *   replace_in_row  — замена только в строках таблицы, содержащих rowContains
 *                     (например «строка предмета Физика»);
 *   hide_row        — целиком удалить <tr>, содержащий rowContains
 *                     (например строки с «Н» на странице пропусков).
 *
 * Scope: подстрока в original_url или local_path (без учёта регистра),
 * пустая — правило действует на все HTML-страницы зеркала.
 */

import * as cheerio from 'cheerio';
import type { AnyNode, Element, Text } from 'domhandler';
import type { OverrideRecord } from './types.js';

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'title']);

export interface OverrideResult {
  html: string;
  /** id правил, которые изменили страницу. */
  firedRules: number[];
  /** Суммарное число замен/удалений. */
  replacements: number;
}

export function ruleAppliesToPage(rule: OverrideRecord, url: string, localPath: string): boolean {
  if (!rule.scope) return true;
  const s = rule.scope.toLowerCase();
  return url.toLowerCase().includes(s) || localPath.toLowerCase().includes(s);
}

function walkTextNodes(node: AnyNode, cb: (t: Text) => void): void {
  if (node.type === 'text') {
    cb(node as Text);
    return;
  }
  if (node.type === 'tag') {
    const tag = (node as Element).tagName?.toLowerCase();
    if (tag && SKIP_TAGS.has(tag)) return;
  }
  for (const child of (node as { children?: AnyNode[] }).children ?? []) walkTextNodes(child, cb);
}

/** Замена в текстовых узлах поддерева; возвращает число изменённых узлов. */
function replaceInNode(node: AnyNode, find: string, replace: string, isRegex: boolean): number {
  let changed = 0;
  if (isRegex) {
    let re: RegExp;
    try {
      re = new RegExp(find, 'g');
    } catch {
      return 0; // некорректный regex — правило молча пропускаем
    }
    walkTextNodes(node, (t) => {
      const after = t.data.replace(re, replace);
      if (after !== t.data) {
        t.data = after;
        changed++;
      }
    });
  } else {
    walkTextNodes(node, (t) => {
      if (t.data.includes(find)) {
        t.data = t.data.split(find).join(replace);
        changed++;
      }
    });
  }
  return changed;
}

/** Регистрозависимое вхождение: «Н» не ловит «Матан», только точное совпадение символов. */
const contains = (haystack: string, needle: string): boolean => (needle ? haystack.includes(needle) : false);

export function applyOverrides(
  html: string,
  rules: OverrideRecord[],
  page: { url: string; localPath: string }
): OverrideResult {
  const active = rules.filter((r) => r.enabled && ruleAppliesToPage(r, page.url, page.localPath));
  if (!active.length) return { html, firedRules: [], replacements: 0 };

  const $ = cheerio.load(html);
  const firedRules: number[] = [];
  let replacements = 0;

  for (const rule of active) {
    let hit = 0;
    switch (rule.kind) {
      case 'replace_text': {
        const roots: AnyNode[] = rule.onlyTables
          ? ($('table').toArray() as unknown as AnyNode[])
          : [$.root()[0]];
        for (const root of roots) {
          hit += replaceInNode(root, rule.find, rule.replace, rule.isRegex);
        }
        break;
      }
      case 'replace_in_row': {
        if (!rule.rowContains || !rule.find) break;
        $('tr').each((_, tr) => {
          const row = $(tr);
          if (!contains(row.text(), rule.rowContains)) return;
          hit += replaceInNode(tr as unknown as AnyNode, rule.find, rule.replace, rule.isRegex);
        });
        break;
      }
      case 'hide_row': {
        if (!rule.rowContains) break;
        $('tr').each((_, tr) => {
          const row = $(tr);
          if (contains(row.text(), rule.rowContains)) {
            row.remove();
            hit++;
          }
        });
        break;
      }
    }
    if (hit > 0) {
      firedRules.push(rule.id);
      replacements += hit;
    }
  }

  if (!replacements) return { html, firedRules: [], replacements: 0 };
  return { html: $.html(), firedRules, replacements };
}
