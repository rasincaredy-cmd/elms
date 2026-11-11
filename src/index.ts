/**
 * CLI-точка входа ELMS.
 *
 * Команды:
 *   crawl [--max-pages N] [--max-depth N] [--delay-ms N] [--skip-existing]
 *         BFS-обход источника, построение карты и статического зеркала.
 *   serve [--port N] [--host H]
 *         Локальный прокси-сервер (деро решений: кэш → ревалидация → источник).
 *   sync  [--force] [--ttl-hours H]
 *         Синхронизация по времени: перекачивать только устаревшее.
 *   status
 *         Статистика хранилища.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, PROJECT_ROOT, type ElmsConfig } from './config.js';
import { crawl } from './crawler.js';
import { ElmsDb } from './db.js';
import { createLogger } from './logger.js';
import { createProxyApp } from './proxy.js';
import { Storage } from './storage.js';
import { syncResources } from './sync.js';

const log = createLogger('elms');

function numArg(values: Record<string, string | boolean | undefined>, key: string): number | undefined {
  const raw = values[key];
  if (typeof raw !== 'string' || raw === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

function bytesHuman(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function openStack(cfg: ElmsConfig): { db: ElmsDb; storage: Storage } {
  const storage = new Storage(cfg.filesDir);
  const db = new ElmsDb(cfg.dbFile);
  return { db, storage };
}

async function cmdCrawl(cfg: ElmsConfig, values: Record<string, string | boolean | undefined>): Promise<void> {
  const { db, storage } = openStack(cfg);
  try {
    await crawl(cfg, db, storage, {
      maxPages: numArg(values, 'max-pages'),
      maxDepth: numArg(values, 'max-depth'),
      delayMs: numArg(values, 'delay-ms'),
    }, { skipExisting: values['skip-existing'] === true });
  } finally {
    db.close();
  }
}

async function cmdServe(cfg: ElmsConfig, values: Record<string, string | boolean | undefined>): Promise<void> {
  const { db, storage } = openStack(cfg);
  const host = (typeof values.host === 'string' && values.host) || cfg.host;
  const port = numArg(values, 'port') ?? cfg.port;
  const { app, dispose } = createProxyApp(cfg, db, storage);

  const server = app.listen(port, host, () => {
    log.info(`прокси запущен: http://${host}:${port}  (источник: ${cfg.origin})`);
    const start = cfg.startPath.startsWith('/') ? cfg.startPath : '/' + cfg.startPath;
    log.info(`стартовая страница:  http://${host}:${port}${start}`);
    log.info(`панель API:          http://${host}:${port}/api/health`);
  });
  server.on('error', (err) => {
    log.error(`не удалось слушать ${host}:${port} — ${String(err)}`);
    process.exitCode = 1;
    dispose();
    db.close();
  });

  const shutdown = (): void => {
    log.info('останавливаюсь…');
    dispose();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    // если соединения держат сервер открытым — выходим принудительно
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdSync(cfg: ElmsConfig, values: Record<string, string | boolean | undefined>): Promise<void> {
  const { db, storage } = openStack(cfg);
  try {
    const ttlHours = numArg(values, 'ttl-hours');
    await syncResources(cfg, db, storage, {
      force: values.force === true,
      ttlMs: ttlHours !== undefined ? ttlHours * 3_600_000 : undefined,
    });
  } finally {
    db.close();
  }
}

function cmdReset(cfg: ElmsConfig): void {
  if (fs.existsSync(cfg.storageDir)) {
    try {
      fs.rmSync(cfg.storageDir, { recursive: true, force: true });
      console.log(`Хранилище удалено: ${cfg.storageDir}`);
    } catch (err) {
      console.error(`Не удалось удалить ${cfg.storageDir}: ${String(err)}`);
      console.error('Остановите сервер (Ctrl+C в окне npm run serve) и повторите.');
      process.exitCode = 1;
      return;
    }
  } else {
    console.log('Хранилище уже пусто.');
  }
  const envFile = path.join(PROJECT_ROOT, '.env');
  if (fs.existsSync(envFile) && /ELMS_COOKIE=\S/.test(fs.readFileSync(envFile, 'utf8'))) {
    console.log('ВНИМАНИЕ: в .env есть ELMS_COOKIE. Если этот файл у кого-то был — перелогиньтесь в ETIS (старая сессия станет невалидной).');
  }
  console.log('Готово: кэш и БД очищены. Следующий запуск npm run serve начнёт с пустого хранилища.');
}

function cmdStatus(cfg: ElmsConfig): void {
  const { db } = openStack(cfg);
  try {
    const stats = db.stats();
    console.log(`Источник:        ${cfg.origin}`);
    console.log(`Область зеркала: ${cfg.scopePaths.join(', ')}`);
    console.log(`TTL кэша:        ${(cfg.ttlMs / 3_600_000).toFixed(1)} ч`);
    console.log(`БД:              ${cfg.dbFile}`);
    console.log(`Файлы:           ${cfg.filesDir}`);
    console.log(`\nРесурсов: ${stats.total} (${bytesHuman(stats.totalBytes)})`);
    console.log('\nПо типам:');
    for (const row of stats.byKind) {
      console.log(`  ${row.kind.padEnd(7)} ${String(row.count).padStart(5)}  ${bytesHuman(row.bytes)}`);
    }
    console.log('\nПо статусам:');
    for (const row of stats.byStatus) {
      console.log(`  ${row.status.padEnd(7)} ${String(row.count).padStart(5)}`);
    }
  } finally {
    db.close();
  }
}

function help(): void {
  console.log(`ELMS — ETIS Local Mirror System

Использование: npm run <команда> [-- флаги]

  crawl  [--max-pages N] [--max-depth N] [--delay-ms N] [--skip-existing]
  serve  [--port N] [--host H]
  sync   [--force] [--ttl-hours H]
  status
  reset  — очистить хранилище (кэш, БД; cookie в .env не трогает)

Переменные окружения и .env — см. .env.example`);
}

async function main(): Promise<void> {
  const [command = ''] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    help();
    return;
  }
  const commands = new Set(['crawl', 'serve', 'sync', 'status', 'reset']);
  if (!commands.has(command)) {
    console.error(`Неизвестная команда: ${command}\n`);
    help();
    process.exitCode = 1;
    return;
  }

  const { values } = parseArgs({
    options: {
      'max-pages': { type: 'string' },
      'max-depth': { type: 'string' },
      'delay-ms': { type: 'string' },
      'skip-existing': { type: 'boolean' },
      port: { type: 'string' },
      host: { type: 'string' },
      force: { type: 'boolean' },
      'ttl-hours': { type: 'string' },
    },
    strict: false,
  });

  const cfg = loadConfig();
  switch (command) {
    case 'crawl':
      await cmdCrawl(cfg, values);
      break;
    case 'serve':
      await cmdServe(cfg, values);
      break;
    case 'sync':
      await cmdSync(cfg, values);
      break;
    case 'status':
      cmdStatus(cfg);
      break;
    case 'reset':
      cmdReset(cfg);
      break;
  }
}

main().catch((err) => {
  log.error(String(err));
  process.exitCode = 1;
});
