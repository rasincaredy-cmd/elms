/**
 * Файловое хранилище зеркала (каталог filesDir) + наблюдатель за изменениями.
 *
 * Контракт:
 *   - save() атомарно пишет файл (tmp + rename) и регистрирует «свою» запись,
 *     чтобы watcher не пометил наш собственный файл как внешнее редактирование;
 *   - resolve() защищает от выхода за пределы filesDir (path traversal);
 *   - watch() следит за внешними изменениями (hot reload, Фаза 4).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';

const log = createLogger('storage');

const SELF_WRITE_GRACE_MS = 1200;
const WATCH_DEBOUNCE_MS = 150;

export class Storage {
  readonly filesDir: string;
  /** Время последней нашей записи в файл: localPath → epoch ms. */
  private selfWrites = new Map<string, number>();
  private watcher: fs.FSWatcher | null = null;
  private pending = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(filesDir: string) {
    this.filesDir = path.resolve(filesDir);
    fs.mkdirSync(this.filesDir, { recursive: true });
  }

  /** Абсолютный путь + защита от выхода за пределы filesDir. */
  resolve(localPath: string): string {
    const abs = path.resolve(this.filesDir, localPath.replace(/^\/+/, ''));
    if (abs !== this.filesDir && !abs.startsWith(this.filesDir + path.sep)) {
      throw new Error(`Путь вне хранилища: ${localPath}`);
    }
    return abs;
  }

  save(localPath: string, data: Buffer | string): void {
    const abs = this.resolve(localPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.elms-tmp';
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, abs);
    this.selfWrites.set(localPath, Date.now());
  }

  read(localPath: string): Buffer {
    return fs.readFileSync(this.resolve(localPath));
  }

  exists(localPath: string): boolean {
    try {
      return fs.statSync(this.resolve(localPath)).isFile();
    } catch {
      return false;
    }
  }

  size(localPath: string): number {
    return fs.statSync(this.resolve(localPath)).size;
  }

  mtime(localPath: string): number {
    return fs.statSync(this.resolve(localPath)).mtimeMs;
  }

  /**
   * Рекурсивное наблюдение (Windows поддерживает recursive: true).
   * Внешние изменения (не наши save в последние SELF_WRITE_GRACE_MS мс)
   * debounce'ятся и отдаются колбэку в виде posix-localPath.
   */
  watch(onExternalChange: (localPath: string) => void): () => void {
    this.watcher = fs.watch(this.filesDir, { recursive: true }, (event, filename) => {
      if (!filename || filename.endsWith('.elms-tmp')) return;
      const localPath = filename.split(path.sep).join('/');
      const since = this.selfWrites.get(localPath) ?? 0;
      if (Date.now() - since < SELF_WRITE_GRACE_MS) return;
      const prev = this.pending.get(localPath);
      if (prev) clearTimeout(prev);
      this.pending.set(
        localPath,
        setTimeout(() => {
          this.pending.delete(localPath);
          if (!this.exists(localPath)) return; // удаления не отслеживаем
          log.debug(`внешнее изменение: ${localPath}`);
          onExternalChange(localPath);
        }, WATCH_DEBOUNCE_MS)
      );
    });
    return () => {
      this.watcher?.close();
      this.watcher = null;
      for (const t of this.pending.values()) clearTimeout(t);
      this.pending.clear();
    };
  }
}
