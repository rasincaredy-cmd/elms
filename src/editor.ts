/**
 * Editability API (Фаза 4): программное редактирование локального контента.
 *
 * Контракт (все ответы — JSON, ошибки: { error: { code, message } }):
 *   GET  /api/list[?kind=&status=&q=&limit=&offset=]  — список ресурсов
 *   GET  /api/map[?limit=]                            — карта Original_URL ↔ Local_File_Name
 *   GET  /api/stats                                   — статистика хранилища
 *   GET  /api/edit/<localPath>[?encoding=base64]      — содержимое файла (текст или base64)
 *   PUT  /api/edit/<localPath>  body: новый контент   — перезапись + пометка edited
 *   POST /api/edit/<localPath>/revert                 — перекачать из источника (затирает правки)
 *
 * <localPath> — путь внутри filesDir (например pls/stu_cus_et/etis.html),
 * может содержать вложенные каталоги. Выход за пределы хранилища — 400.
 */

import express, { type Request, type Response, type NextFunction } from 'express';
import type { ElmsConfig } from './config.js';
import { ElmsDb } from './db.js';
import { fetchUpstream, UpstreamError } from './fetcher.js';
import { createLogger } from './logger.js';
import { saveResource } from './persist.js';
import { Storage } from './storage.js';
import type { ContentKind, OverrideInput, OverrideKind, ResourceRecord, ResourceStatus } from './types.js';

const log = createLogger('edit');

export function createEditorRouter(cfg: ElmsConfig, db: ElmsDb, storage: Storage): express.Router {
  const router = express.Router();

  const notFound = (res: Response): void => {
    res.status(404).json({ error: { code: 'not_found', message: 'Ресурс не найден в зеркале' } });
  };
  const fail = (res: Response, status: number, code: string, message: string): void => {
    res.status(status).json({ error: { code, message } });
  };

  /** localPath из wildcard-параметра: без ведущих слэшей, защищён от traversal. */
  function localPathFrom(req: Request): string | null {
    const raw = String(req.params[0] ?? '').replace(/^\/+|\/+$/g, '');
    if (!raw) return null;
    try {
      storage.resolve(raw); // бросит при выходе за filesDir
      return raw;
    } catch {
      return null;
    }
  }

  // --- Список ресурсов -----------------------------------------------------
  router.get('/list', (req, res) => {
    const items = db.list({
      kind: (req.query.kind as ContentKind) || undefined,
      status: (req.query.status as ResourceStatus) || undefined,
      q: (req.query.q as string) || undefined,
      limit: Math.min(Number(req.query.limit) || 200, 10_000),
      offset: Number(req.query.offset) || 0,
    });
    res.json({ total: items.length, items });
  });

  // --- Карта соответствий (мандат Фазы 1) -----------------------------------
  router.get('/map', (req, res) => {
    const items = db
      .list({ limit: Math.min(Number(req.query.limit) || 1000, 10_000) })
      .map((r) => ({ originalUrl: r.originalUrl, localPath: r.localPath, kind: r.kind, status: r.status }));
    res.json({ total: items.length, items });
  });

  // --- Статистика ------------------------------------------------------------
  router.get('/stats', (_req, res) => {
    res.json(db.stats());
  });

  // --- Чтение содержимого -----------------------------------------------------
  router.get('/edit/*', (req, res) => {
    const localPath = localPathFrom(req);
    if (!localPath) return fail(res, 400, 'bad_path', 'Некорректный localPath');
    const rec = db.getByLocalPath(localPath) ?? db.findByLocalPathCi(localPath);
    if (!rec) return notFound(res);
    if (!storage.exists(rec.localPath)) return fail(res, 410, 'file_missing', 'Файл отсутствует на диске');

    if (req.query.encoding === 'base64') {
      return res.json({ record: rec, contentBase64: storage.read(rec.localPath).toString('base64') });
    }
    if (!rec.isEditable) {
      return fail(res, 415, 'binary', 'Бинарный контент: используйте ?encoding=base64');
    }
    res.json({ record: rec, content: storage.read(rec.localPath).toString('utf-8') });
  });

  // --- Запись содержимого (hot reload: файл+БД обновляются немедленно) --------
  router.put(
    '/edit/*',
    express.text({ type: () => true, limit: '25mb' }),
    (req: Request, res: Response, next: NextFunction) => {
      const localPath = localPathFrom(req);
      if (!localPath) return fail(res, 400, 'bad_path', 'Некорректный localPath');
      const rec = db.getByLocalPath(localPath) ?? db.findByLocalPathCi(localPath);
      if (!rec) return notFound(res);
      if (!rec.isEditable) return fail(res, 409, 'not_editable', `Ресурс kind=${rec.kind} нельзя редактировать как текст`);
      try {
        const body = typeof req.body === 'string' ? req.body : String(req.body ?? '');
        storage.save(rec.localPath, body);
        db.markEdited(rec.localPath, Buffer.byteLength(body));
        log.info(`отредактировано: ${rec.localPath}`);
        const updated = db.getByLocalPath(rec.localPath) as ResourceRecord;
        res.json({ record: updated });
      } catch (err) {
        next(err);
      }
    }
  );

  // --- Откат к версии источника ------------------------------------------------
  router.post('/edit/*/revert', async (req, res, next) => {
    try {
      const localPath = localPathFrom(req);
      if (!localPath) return fail(res, 400, 'bad_path', 'Некорректный localPath');
      const rec = db.getByLocalPath(localPath) ?? db.findByLocalPathCi(localPath);
      if (!rec) return notFound(res);
      const upstream = await fetchUpstream(rec.originalUrl, {
        cookie: cfg.cookie,
        timeoutMs: cfg.requestTimeoutMs,
        maxBytes: cfg.maxBodyBytes,
      });
      if (upstream.status !== 200) {
        return fail(res, 502, 'origin_error', `Источник ответил HTTP ${upstream.status}`);
      }
      const updated = saveResource(cfg, db, storage, rec.originalUrl, upstream, { rewriteNow: 'proxy' });
      log.info(`revert: перекачано из источника ${rec.localPath}`);
      res.json({ record: updated });
    } catch (err) {
      if (err instanceof UpstreamError) {
        return fail(res, 502, 'origin_unreachable', err.message);
      }
      next(err);
    }
  });

  // --- Правила подстановок (локальный serve-time слой) -----------------------

  const OVERRIDE_KINDS = new Set<OverrideKind>(['replace_text', 'replace_in_row', 'hide_row', 'grade', 'score']);

  function parseOverride(body: unknown): { data?: OverrideInput; error?: string } {
    const b = (body ?? {}) as Record<string, unknown>;
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    const kind = str(b.kind) as OverrideKind;
    if (!OVERRIDE_KINDS.has(kind)) {
      return { error: 'kind должен быть replace_text | replace_in_row | hide_row | grade | score' };
    }
    const data: OverrideInput = {
      enabled: b.enabled === undefined ? true : !!b.enabled,
      kind,
      name: str(b.name),
      scope: str(b.scope),
      find: str(b.find),
      replace: str(b.replace),
      rowContains: str(b.rowContains),
      isRegex: !!b.isRegex,
      onlyTables: b.onlyTables === undefined ? true : !!b.onlyTables,
    };
    if (kind === 'replace_text' && !data.find) return { error: 'replace_text: укажите find' };
    if (kind === 'replace_in_row' && (!data.rowContains || !data.find)) {
      return { error: 'replace_in_row: укажите rowContains и find' };
    }
    if (kind === 'hide_row' && !data.rowContains) return { error: 'hide_row: укажите rowContains' };
    if (kind === 'grade' && (!data.rowContains || !data.replace.trim())) {
      return { error: 'grade: укажите дисциплину (rowContains) и новую оценку (replace)' };
    }
    if (kind === 'score' && (!data.rowContains || !data.replace.trim())) {
      return { error: 'score: укажите тему (rowContains) и новый балл (replace)' };
    }
    if (data.isRegex && data.find) {
      try {
        new RegExp(data.find);
      } catch (err) {
        return { error: `некорректный regex: ${String(err)}` };
      }
    }
    return { data };
  }

  router.get('/overrides', (_req, res) => {
    res.json({ items: db.listOverrides() });
  });

  router.post('/overrides', express.json(), (req, res) => {
    const { data, error } = parseOverride(req.body);
    if (error || !data) return fail(res, 400, 'bad_rule', error ?? 'некорректное правило');
    const created = db.insertOverride(data);
    log.info(`создано правило #${created.id} (${created.kind}) «${created.name}»`);
    res.status(201).json({ record: created });
  });

  router.put('/overrides/:id', express.json(), (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) return fail(res, 400, 'bad_id', 'id должен быть числом');
    const { data, error } = parseOverride(req.body);
    if (error || !data) return fail(res, 400, 'bad_rule', error ?? 'некорректное правило');
    const updated = db.updateOverride(id, data);
    if (!updated) return notFound(res);
    return res.json({ record: updated });
  });

  router.delete('/overrides/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id) || !db.deleteOverride(id)) return notFound(res);
    res.status(204).end();
  });

  // --- Настройки serve-time слоёв --------------------------------------------
  // Белый список ключей и значений — только известные настройки.
  const ABSENCE_MODES = new Set(['off', 'green', 'none']);

  router.get('/settings', (_req, res) => {
    res.json({ absenceMode: db.getSetting('absenceMode') ?? 'off' });
  });

  router.put('/settings', express.json(), (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (key !== 'absenceMode') return fail(res, 400, 'unknown_key', `Неизвестная настройка: ${key}`);
    }
    const mode = String(body.absenceMode ?? '');
    if (mode !== '' && !ABSENCE_MODES.has(mode)) {
      return fail(res, 400, 'bad_value', 'absenceMode: off | green | none');
    }
    if (mode !== '') {
      db.setSetting('absenceMode', mode);
      log.info(`настройка absenceMode = ${mode}`);
    }
    return res.json({ absenceMode: db.getSetting('absenceMode') ?? 'off' });
  });

  return router;
}
