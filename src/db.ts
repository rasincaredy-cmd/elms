/**
 * Persistence Layer: SQLite-хранилище метаданных зеркала.
 *
 * Контракт:
 *   - Каждая запись соответствует ровно одному файлу в filesDir.
 *   - original_url уникален; local_path уникален (включая регистр — Windows FS
 *     регистронезависима, поэтому коллизии проверяются через lower()).
 *   - Все изменения файла на диске сопровождаются изменением записи (и наоборот).
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ContentKind, OverrideInput, OverrideKind, OverrideRecord, ResourceRecord, ResourceStatus, ResourceUpsert } from './types.js';
import { hash8 } from './urls.js';

interface Row {
  id: number;
  original_url: string;
  local_path: string;
  content_type: string;
  kind: ContentKind;
  status: ResourceStatus;
  is_editable: number;
  bytes: number;
  etag: string | null;
  last_modified_remote: number | null;
  last_fetched_at: number;
  rewritten_at: number | null;
  edited_at: number | null;
}

interface OverrideRow {
  id: number;
  enabled: number;
  kind: OverrideKind;
  name: string;
  scope: string;
  find: string;
  replace: string;
  row_contains: string;
  is_regex: number;
  only_tables: number;
  hits: number;
  created_at: number;
  updated_at: number;
}

function toOverride(r: OverrideRow): OverrideRecord {
  return {
    id: r.id,
    enabled: !!r.enabled,
    kind: r.kind,
    name: r.name,
    scope: r.scope,
    find: r.find,
    replace: r.replace,
    rowContains: r.row_contains,
    isRegex: !!r.is_regex,
    onlyTables: !!r.only_tables,
    hits: r.hits,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  original_url TEXT NOT NULL UNIQUE,
  local_path TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  kind TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'ok',
  is_editable INTEGER NOT NULL DEFAULT 1,
  bytes INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  last_modified_remote INTEGER,
  last_fetched_at INTEGER NOT NULL,
  rewritten_at INTEGER,
  edited_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resources_local ON resources(local_path);
CREATE INDEX IF NOT EXISTS idx_resources_kind ON resources(kind);
CREATE INDEX IF NOT EXISTS idx_resources_status ON resources(status);

CREATE TABLE IF NOT EXISTS overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enabled INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  find TEXT NOT NULL DEFAULT '',
  replace TEXT NOT NULL DEFAULT '',
  row_contains TEXT NOT NULL DEFAULT '',
  is_regex INTEGER NOT NULL DEFAULT 0,
  only_tables INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function toRecord(r: Row): ResourceRecord {
  return {
    id: r.id,
    originalUrl: r.original_url,
    localPath: r.local_path,
    contentType: r.content_type,
    kind: r.kind,
    status: r.status,
    isEditable: !!r.is_editable,
    bytes: r.bytes,
    etag: r.etag,
    lastModifiedRemote: r.last_modified_remote,
    lastFetchedAt: r.last_fetched_at,
    rewrittenAt: r.rewritten_at,
    editedAt: r.edited_at,
  };
}

export interface ListFilter {
  kind?: ContentKind;
  status?: ResourceStatus;
  /** Подстрока для поиска по original_url / local_path. */
  q?: string;
  limit?: number;
  offset?: number;
}

export interface DbStats {
  total: number;
  byKind: Array<{ kind: ContentKind; count: number; bytes: number }>;
  byStatus: Array<{ status: ResourceStatus; count: number }>;
  totalBytes: number;
}

export class ElmsDb {
  private db: Database.Database;

  private stmt = {} as {
    upsert: Database.Statement;
    byUrl: Database.Statement;
    byPath: Database.Statement;
    byPathCi: Database.Statement;
    touchFetched: Database.Statement;
    markEdited: Database.Statement;
    markRewritten: Database.Statement;
    deleteByPath: Database.Statement;
  };

  private stmtO = {} as {
    list: Database.Statement;
    byId: Database.Statement;
    insert: Database.Statement;
    update: Database.Statement;
    del: Database.Statement;
    bump: Database.Statement;
  };

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
    this.prepare();
  }

  private prepare(): void {
    this.stmt.upsert = this.db.prepare(`
      INSERT INTO resources
        (original_url, local_path, content_type, kind, status, is_editable,
         bytes, etag, last_modified_remote, last_fetched_at, rewritten_at, edited_at)
      VALUES
        (@originalUrl, @localPath, @contentType, @kind, @status, @isEditable,
         @bytes, @etag, @lastModifiedRemote, @lastFetchedAt, @rewrittenAt, @editedAt)
      ON CONFLICT(original_url) DO UPDATE SET
        local_path = excluded.local_path,
        content_type = excluded.content_type,
        kind = excluded.kind,
        status = excluded.status,
        is_editable = excluded.is_editable,
        bytes = excluded.bytes,
        etag = excluded.etag,
        last_modified_remote = excluded.last_modified_remote,
        last_fetched_at = excluded.last_fetched_at,
        rewritten_at = excluded.rewritten_at,
        edited_at = excluded.edited_at
    `);
    this.stmt.byUrl = this.db.prepare('SELECT * FROM resources WHERE original_url = ?');
    this.stmt.byPath = this.db.prepare('SELECT * FROM resources WHERE local_path = ?');
    this.stmt.byPathCi = this.db.prepare('SELECT * FROM resources WHERE lower(local_path) = lower(?)');
    this.stmt.touchFetched = this.db.prepare(`
      UPDATE resources SET
        last_fetched_at = ?,
        etag = COALESCE(?, etag),
        last_modified_remote = COALESCE(?, last_modified_remote),
        status = CASE WHEN status = 'edited' THEN 'edited' ELSE 'ok' END
      WHERE id = ?
    `);
    this.stmt.markEdited = this.db.prepare(
      "UPDATE resources SET status = 'edited', edited_at = ?, bytes = ? WHERE local_path = ?"
    );
    this.stmt.markRewritten = this.db.prepare(
      'UPDATE resources SET rewritten_at = ?, bytes = CASE WHEN ? >= 0 THEN ? ELSE bytes END WHERE local_path = ?'
    );
    this.stmt.deleteByPath = this.db.prepare('DELETE FROM resources WHERE local_path = ?');
    this.stmtO = {
      list: this.db.prepare('SELECT * FROM overrides ORDER BY id'),
      byId: this.db.prepare('SELECT * FROM overrides WHERE id = ?'),
      insert: this.db.prepare(`
        INSERT INTO overrides
          (enabled, kind, name, scope, find, replace, row_contains, is_regex, only_tables, hits, created_at, updated_at)
        VALUES
          (@enabled, @kind, @name, @scope, @find, @replace, @rowContains, @isRegex, @onlyTables, 0, @now, @now)
      `),
      update: this.db.prepare(`
        UPDATE overrides SET
          enabled = @enabled, kind = @kind, name = @name, scope = @scope,
          find = @find, replace = @replace, row_contains = @rowContains,
          is_regex = @isRegex, only_tables = @onlyTables, updated_at = @now
        WHERE id = @id
      `),
      del: this.db.prepare('DELETE FROM overrides WHERE id = ?'),
      bump: this.db.prepare('UPDATE overrides SET hits = hits + ? WHERE id = ?'),
    };
  }

  /** Вставка или полное обновление записи по original_url (local_path у вызывающего). */
  upsert(rec: ResourceUpsert): ResourceRecord {
    // better-sqlite3 не биндит boolean — конвертируем в 0/1
    this.stmt.upsert.run({ ...rec, isEditable: rec.isEditable ? 1 : 0 });
    return this.getByOriginalUrl(rec.originalUrl) as ResourceRecord;
  }

  getByOriginalUrl(url: string): ResourceRecord | undefined {
    const row = this.stmt.byUrl.get(url) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  getByLocalPath(localPath: string): ResourceRecord | undefined {
    const row = this.stmt.byPath.get(localPath) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  /** Регистронезависимый поиск (Windows/NTFS). */
  findByLocalPathCi(localPath: string): ResourceRecord | undefined {
    const row = this.stmt.byPathCi.get(localPath) as Row | undefined;
    return row ? toRecord(row) : undefined;
  }

  /**
   * Подобрать свободное локальное имя: детерминированное, а при коллизии
   * (другой original_url занял это имя) — с суффиксом `-h<hash8(url)>`.
   */
  allocateLocalPath(url: string, preferredLocalPath: string): string {
    const taken = (candidate: string): boolean => {
      const row = this.findByLocalPathCi(candidate);
      return !!row && row.originalUrl !== url;
    };
    if (!taken(preferredLocalPath)) return preferredLocalPath;
    const dot = preferredLocalPath.lastIndexOf('.');
    const stem = dot > preferredLocalPath.lastIndexOf('/') ? preferredLocalPath.slice(0, dot) : preferredLocalPath;
    const ext = dot > preferredLocalPath.lastIndexOf('/') ? preferredLocalPath.slice(dot) : '';
    let candidate = `${stem}-h${hash8(url)}${ext}`;
    for (let i = 2; taken(candidate); i++) candidate = `${stem}-h${hash8(url)}-${i}${ext}`;
    return candidate;
  }

  /** Подтверждение актуальности (304 Not Modified): не затирает статус 'edited'. */
  touchFetched(id: number, opts: { etag?: string | null; lastModifiedRemote?: number | null }): void {
    this.stmt.touchFetched.run(Date.now(), opts.etag ?? null, opts.lastModifiedRemote ?? null, id);
  }

  markEdited(localPath: string, bytes: number): void {
    this.stmt.markEdited.run(Date.now(), bytes, localPath);
  }

  markRewritten(localPath: string, bytes?: number): void {
    const b = bytes ?? -1;
    this.stmt.markRewritten.run(Date.now(), b, b, localPath);
  }

  deleteByLocalPath(localPath: string): void {
    this.stmt.deleteByPath.run(localPath);
  }

  list(filter: ListFilter = {}): ResourceRecord[] {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (filter.kind) { where.push('kind = @kind'); params.kind = filter.kind; }
    if (filter.status) { where.push('status = @status'); params.status = filter.status; }
    if (filter.q) {
      where.push('(original_url LIKE @q OR local_path LIKE @q)');
      params.q = `%${filter.q}%`;
    }
    const sql = `SELECT * FROM resources ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY last_fetched_at DESC LIMIT @limit OFFSET @offset`;
    params.limit = filter.limit ?? 1000;
    params.offset = filter.offset ?? 0;
    return (this.db.prepare(sql).all(params) as Row[]).map(toRecord);
  }

  stats(): DbStats {
    const total = (this.db.prepare('SELECT COUNT(*) c FROM resources').get() as { c: number }).c;
    const byKind = this.db
      .prepare('SELECT kind, COUNT(*) count, COALESCE(SUM(bytes),0) bytes FROM resources GROUP BY kind')
      .all() as Array<{ kind: ContentKind; count: number; bytes: number }>;
    const byStatus = this.db
      .prepare('SELECT status, COUNT(*) count FROM resources GROUP BY status')
      .all() as Array<{ status: ResourceStatus; count: number }>;
    return {
      total,
      byKind,
      byStatus,
      totalBytes: byKind.reduce((acc, r) => acc + r.bytes, 0),
    };
  }

  close(): void {
    this.db.close();
  }

  // --- Правила подстановок (локальный serve-time слой) ----------------------

  listOverrides(filter: { enabledOnly?: boolean } = {}): OverrideRecord[] {
    const rows = this.stmtO.list.all() as OverrideRow[];
    return rows.map(toOverride).filter((r) => !filter.enabledOnly || r.enabled);
  }

  getOverride(id: number): OverrideRecord | undefined {
    const row = this.stmtO.byId.get(id) as OverrideRow | undefined;
    return row ? toOverride(row) : undefined;
  }

  insertOverride(data: OverrideInput): OverrideRecord {
    const now = Date.now();
    this.stmtO.insert.run({
      enabled: data.enabled ? 1 : 0,
      kind: data.kind,
      name: data.name,
      scope: data.scope,
      find: data.find,
      replace: data.replace,
      rowContains: data.rowContains,
      isRegex: data.isRegex ? 1 : 0,
      onlyTables: data.onlyTables ? 1 : 0,
      now,
    });
    const last = this.db.prepare('SELECT last_insert_rowid() id').get() as { id: number };
    return this.getOverride(last.id) as OverrideRecord;
  }

  updateOverride(id: number, data: OverrideInput): OverrideRecord | undefined {
    if (!this.getOverride(id)) return undefined;
    this.stmtO.update.run({
      id,
      enabled: data.enabled ? 1 : 0,
      kind: data.kind,
      name: data.name,
      scope: data.scope,
      find: data.find,
      replace: data.replace,
      rowContains: data.rowContains,
      isRegex: data.isRegex ? 1 : 0,
      onlyTables: data.onlyTables ? 1 : 0,
      now: Date.now(),
    });
    return this.getOverride(id);
  }

  deleteOverride(id: number): boolean {
    return this.stmtO.del.run(id).changes > 0;
  }

  bumpOverrideHits(id: number, delta = 1): void {
    this.stmtO.bump.run(delta, id);
  }

  // --- Настройки (key/value) --------------------------------------------------

  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
}
