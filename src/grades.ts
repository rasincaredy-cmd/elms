/**
 * Встроенный слой «Оценки» (serve-time, по реальной разметке ETIS stu.signs):
 *
 *   <tr>
 *     <td>Биология [СПО, 9 кл]</td>                                ← дисциплина
 *     <td align="center"><font color="green">5</font></td>          ← оценка
 *     <td align="center"><font color="gray">30.04.2026</font></td>  ← дата
 *     <td>Шаравьёва Ю.О.</td>
 *   </tr>
 *
 * Правило kind='grade': { rowContains: подстрока дисциплины, replace: новая оценка }.
 * Алгоритм: в строках таблиц, где ≥4 td, первая td содержит дисциплину
 * (без учёта регистра), а вторая td — ячейка оценки с <font>-обёрткой,
 * текст внутри <font> заменяется на rule.replace (цвет сохраняется).
 * Дата и преподаватель не трогаются; строки иной структуры (текущие оценки,
 * темы) не совпадают с шаблоном и остаются как есть.
 *
 * Контракт общий: файлы и БД ресурсов не изменяются, правится только ответ,
 * сработавшие правила возвращаются для счётчиков hits (X-ELMS-Overrides).
 */

import * as cheerio from 'cheerio';
import type { OverrideRecord } from './types.js';

export interface GradesResult {
  html: string;
  firedRules: number[];
  changes: number;
}

export function transformGrades(html: string, rules: OverrideRecord[]): GradesResult {
  const gradeRules = rules.filter((r) => r.enabled && r.kind === 'grade');
  if (!gradeRules.length) return { html, firedRules: [], changes: 0 };

  const $ = cheerio.load(html);
  const firedRules: number[] = [];
  let changes = 0;

  for (const rule of gradeRules) {
    const needle = rule.rowContains.toLowerCase();
    const value = rule.replace.trim();
    if (!needle || !value) continue;
    let hit = 0;
    $('tr').each((_, tr) => {
      const $tr = $(tr);
      const tds = $tr.children('td');
      if (tds.length < 4) return; // не строка ведомости/оценок
      const discipline = tds.first().text().trim();
      if (!discipline || !discipline.toLowerCase().includes(needle)) return;
      const gradeCell = tds.eq(1);
      const fontEl = gradeCell.find('font').first();
      if (!fontEl.length) return; // ячейка оценки без <font> — не наш шаблон
      if (fontEl.text().trim() === value) return; // уже такое значение
      fontEl.text(value);
      hit++;
    });
    if (hit > 0) {
      firedRules.push(rule.id);
      changes += hit;
    }
  }

  if (!changes) return { html, firedRules: [], changes: 0 };
  return { html: $.html(), firedRules, changes };
}

/**
 * Слой «Оценки в семестре» (страница stu.signs?p_mode=current).
 *
 * Реальная структура: на дисциплину — <h3>Название</h3> + <table class="common">
 * со строкой-шапкой (Тема|Вид работы|Вид контроля|Оценка|Проходной балл|
 * Балл в рейтинг(текущий|максимальный)|Дата|Преподаватель) и строкой «Всего:».
 * Ячейка оценки — 4-я td: либо <span style="border-bottom:1px dashed">27</span>,
 * либо пустая.
 *
 * Правило kind='score': {rowContains: текст Темы (td0), replace: новый балл}.
 * Строка-кандидат: td ≥ 9 (строки «Всего:» и шапки не проходят), td0 содержит
 * rowContains (регистр НЕ важен). Заменяется текст span в td3; если td3 пуста —
 * балл дописывается в td3.
 */
export function transformCurrentScores(html: string, rules: OverrideRecord[]): GradesResult {
  const scoreRules = rules.filter((r) => r.enabled && r.kind === 'score');
  if (!scoreRules.length) return { html, firedRules: [], changes: 0 };

  const $ = cheerio.load(html);
  const firedRules: number[] = [];
  let changes = 0;

  // только таблицы текущих оценок: в шапке есть и «Тема», и «Оценка»
  const tables = $('table').filter((_, tb) => {
    const head = $(tb).find('tr').first().text();
    return /Тема/i.test(head) && /Оценка/i.test(head);
  });

  for (const rule of scoreRules) {
    const needle = rule.rowContains.toLowerCase();
    const value = rule.replace.trim();
    if (!needle || !value) continue;
    let hit = 0;
    tables.find('tr').each((_, tr) => {
      const $tr = $(tr);
      const tds = $tr.children('td');
      if (tds.length < 9) return; // шапки (th) и «Всего:» мимо
      const topic = tds.first().text().replace(/\s+/g, ' ').trim();
      if (!topic || !topic.toLowerCase().includes(needle)) return;
      const cell = tds.eq(3);
      const span = cell.find('span').first();
      const before = (span.length ? span.text() : cell.text()).trim();
      if (before === value) return;
      if (span.length) span.text(value);
      else cell.text(value);
      hit++;
    });
    if (hit > 0) {
      firedRules.push(rule.id);
      changes += hit;
    }
  }

  if (!changes) return { html, firedRules: [], changes: 0 };
  return { html: $.html(), firedRules, changes };
}
