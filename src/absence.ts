/**
 * Встроенный режим «Пропуски» (serve-time слой, по мотивам реальной разметки ETIS).
 *
 * Реальная структура страницы stu.absence и меню:
 *   - неуважительные пропуски: даты обёрнуты в <font color="red">…</font>;
 *   - уважительные (зелёные): <font color="green" title="командировка">…</font>;
 *   - сводка под таблицей: «Всего пропущено занятий: N» / «Из них по уважительной
 *     причине: M» / <b>По неуважительной причине: K</b>;
 *   - меню на каждой странице: ссылка «Пропущенные занятия (K)».
 *
 * Режимы (настройка absenceMode):
 *   'green' — на всех страницах «Пропущенные занятия (N)» → «Пропущенные занятия»;
 *             на stu.absence удаляются только красные строки, зелёные остаются,
 *             оставшиеся перенумеровываются, сводка пересчитывается по зелёным,
 *             строка «По неуважительной причине» исчезает;
 *   'none'  — скрываются все пропуски (зелёные тоже): таблица заменяется текстом
 *             «Пропущенных занятий нет» (как на семестре без пропусков),
 *             строки сводки удаляются; меню — так же без скобок.
 *
 * Контракт тот же, что у правил: файлы и БД ресурсов не изменяются, правится
 * только ответ; счётчик изменений возвращается вызывающему (X-ELMS-Overrides).
 */

import * as cheerio from 'cheerio';
import type { AnyNode, Element, Text } from 'domhandler';

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'textarea', 'title']);

export type AbsenceMode = 'green' | 'none';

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

export interface AbsenceResult {
  html: string;
  changes: number;
}

export function transformAbsence(html: string, isAbsencePage: boolean, mode: AbsenceMode): AbsenceResult {
  const $ = cheerio.load(html);
  let changes = 0;

  // Меню на всех страницах: убрать «(N)» после «Пропущенные занятия»
  walkTextNodes($.root()[0], (t) => {
    const after = t.data.replace(/Пропущенные занятия\s*\(\d+\)/g, 'Пропущенные занятия');
    if (after !== t.data) {
      t.data = after;
      changes++;
    }
  });

  if (isAbsencePage) {
    if (mode === 'green') {
      // Строки с красными датами (неуважительные) — удалить; зелёные остаются
      const redRows = $('tr').filter((_, tr) => /color\s*=\s*["']red["']/i.test($(tr).html() ?? ''));
      if (redRows.length) {
        redRows.remove();
        changes += redRows.length;
        // перенумеровать оставшиеся строки данных
        let n = 0;
        $('tr').each((_, tr) => {
          const $tr = $(tr);
          if ($tr.find('th').length) return;
          const first = $tr.find('td').first();
          if (/^\d+\s*$/.test(first.text())) first.text(String(++n));
        });
      }

      // Сводка: числа = количеству оставшихся зелёных строк
      const green = $('tr').filter((_, tr) => /color\s*=\s*["']green["']/i.test($(tr).html() ?? '')).length;
      const renumber: Array<[RegExp, string]> = [
        [/Всего пропущено занятий:\s*\d+/g, `Всего пропущено занятий: ${green}`],
        [/Из них по уважительной причине:\s*\d+/gi, `Из них по уважительной причине: ${green}`],
        // «По неуважительной причине: N» — строка исчезает (в т.ч. внутри <b>)
        [/По неуважительной причине:\s*\d+/gi, ''],
      ];
      walkTextNodes($.root()[0], (t) => {
        let after = t.data;
        for (const [re, rep] of renumber) after = after.replace(re, rep);
        if (after !== t.data) {
          t.data = after;
          changes++;
        }
      });
    } else {
      // Режим 'none': вся таблица пропусков → «Пропущенных занятий нет»
      const absTable = $('table').filter((_, tb) => /color\s*=\s*["'](?:red|green)["']/i.test($(tb).html() ?? ''));
      if (absTable.length) {
        absTable.first().replaceWith('<p>Пропущенных занятий нет</p>');
        changes++;
      }
      // и удалить строки сводки (любые числа)
      const wipe: Array<[RegExp, string]> = [
        [/Всего пропущено занятий:\s*\d+/g, ''],
        [/Из них по уважительной причине:\s*\d+/gi, ''],
        [/По неуважительной причине:\s*\d+/gi, ''],
      ];
      walkTextNodes($.root()[0], (t) => {
        let after = t.data;
        for (const [re, rep] of wipe) after = after.replace(re, rep);
        if (after !== t.data) {
          t.data = after;
          changes++;
        }
      });
    }
  }

  if (!changes) return { html, changes: 0 };
  return { html: $.html(), changes };
}
