/**
 * Минимальный логгер без зависимостей: [время] [модуль] сообщение.
 * Уровень задаётся переменной окружения ELMS_LOG (debug|info|warn|error), по умолчанию info.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const currentLevel: number = LEVELS[(process.env.ELMS_LOG as LogLevel) || 'info'] ?? LEVELS.info;

function stamp(): string {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

export interface Logger {
  debug(msg: string, ...extra: unknown[]): void;
  info(msg: string, ...extra: unknown[]): void;
  warn(msg: string, ...extra: unknown[]): void;
  error(msg: string, ...extra: unknown[]): void;
}

export function createLogger(module: string): Logger {
  const prefix = `[${module}]`;
  return {
    debug: (msg, ...extra) => LEVELS.debug >= currentLevel && console.log(`${stamp()} ${prefix} ${msg}`, ...extra),
    info: (msg, ...extra) => LEVELS.info >= currentLevel && console.log(`${stamp()} ${prefix} ${msg}`, ...extra),
    warn: (msg, ...extra) => LEVELS.warn >= currentLevel && console.warn(`${stamp()} ${prefix} ${msg}`, ...extra),
    error: (msg, ...extra) => LEVELS.error >= currentLevel && console.error(`${stamp()} ${prefix} ${msg}`, ...extra),
  };
}
