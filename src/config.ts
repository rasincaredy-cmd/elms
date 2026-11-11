/**
 * Конфигурация ELMS. Единственная точка, где рождаются все настройки.
 *
 * Приоритет источников (от низшего к высшему):
 *   1. Значения по умолчанию (под ETIS student.psu.ru)
 *   2. Файл .env в корне проекта
 *   3. Переменные окружения процесса (ELMS_*)
 *   4. Явные overrides (используется тестами)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CrawlSettings } from './types.js';

export interface ElmsConfig {
  /** Протокол+хост источника без завершающего '/', например https://student.psu.ru */
  origin: string;
  /** Базовый путь приложения ETIS со слэшами, например /pls/stu_cus_et/ */
  basePath: string;
  /** Полный путь стартовой страницы обхода (от корня сайта). */
  startPath: string;
  /** Префиксы путей, которые разрешено зеркалировать. */
  scopePaths: string[];
  /** Адрес, на котором слушает прокси. */
  host: string;
  port: number;
  /** Свежесть кэша: пока now - lastFetchedAt < ttlMs, копия считается актуальной. */
  ttlMs: number;
  requestTimeoutMs: number;
  /** Защита от гигантских ответов. */
  maxBodyBytes: number;
  /** Cookie авторизованной сессии ETIS (пересылается источнику при обходе/синхронизации). */
  cookie: string;
  storageDir: string;
  dbFile: string;
  filesDir: string;
  crawl: CrawlSettings;
}

/** Корень проекта = каталог src/.. (файл запускается через tsx из src или dist). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
  } catch {
    /* .env не обязателен */
  }
  return out;
}

function intEnv(env: Record<string, string>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function buildConfig(env: Record<string, string>, overrides?: Partial<ElmsConfig>): ElmsConfig {
  const origin = (env.ELMS_ORIGIN || 'https://student.psu.ru').replace(/\/+$/, '');
  let basePath = env.ELMS_BASE_PATH || '/pls/stu_cus_et/';
  if (!basePath.startsWith('/')) basePath = '/' + basePath;
  if (!basePath.endsWith('/')) basePath += '/';

  const defaultStart = basePath + 'etis.html';
  const startPath = env.ELMS_START_PATH || defaultStart;
  const scopePaths = (env.ELMS_SCOPE_PATHS || basePath)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const storageDir = path.resolve(PROJECT_ROOT, 'storage');

  const cfg: ElmsConfig = {
    origin,
    basePath,
    startPath: startPath.startsWith('/') ? startPath : '/' + startPath,
    scopePaths,
    host: env.ELMS_HOST || '127.0.0.1',
    port: intEnv(env, 'ELMS_PORT', 8642),
    ttlMs: intEnv(env, 'ELMS_TTL_HOURS', 24) * 3_600_000,
    requestTimeoutMs: intEnv(env, 'ELMS_REQUEST_TIMEOUT_MS', 20_000),
    maxBodyBytes: intEnv(env, 'ELMS_MAX_BODY_MB', 15) * 1024 * 1024,
    cookie: env.ELMS_COOKIE || '',
    storageDir,
    dbFile: path.join(storageDir, 'elms.sqlite'),
    filesDir: path.join(storageDir, 'files'),
    crawl: {
      maxPages: intEnv(env, 'ELMS_CRAWL_MAX_PAGES', 150),
      maxDepth: intEnv(env, 'ELMS_CRAWL_MAX_DEPTH', 5),
      delayMs: intEnv(env, 'ELMS_CRAWL_DELAY_MS', 250),
    },
  };
  return { ...cfg, ...(overrides ?? {}), crawl: { ...cfg.crawl, ...(overrides?.crawl ?? {}) } };
}

/** Полная конфигурация: дефолты → .env → process.env → overrides. */
export function loadConfig(overrides?: Partial<ElmsConfig>): ElmsConfig {
  const dotenv = loadDotEnv(path.join(PROJECT_ROOT, '.env'));
  const env = { ...dotenv, ...process.env } as Record<string, string>;
  return buildConfig(env, overrides);
}
