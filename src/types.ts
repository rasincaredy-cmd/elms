/**
 * Общие типы ELMS — контракт данных, общий для всех модулей.
 */

/** Категория контента. Определяет, переписываем ли мы файл и можно ли его редактировать. */
export type ContentKind = 'html' | 'css' | 'js' | 'json' | 'image' | 'font' | 'text' | 'other';

/** Жизненный цикл локальной копии ресурса. */
export type ResourceStatus = 'ok' | 'stale' | 'edited' | 'error';

/**
 * Одна запись карты зеркала (строка таблицы `resources`).
 * Контракт Persistence Layer: файл на диске и запись в БД всегда меняются вместе.
 */
export interface ResourceRecord {
  id: number;
  /** Канонический URL на исходном ETIS, включая query (без hash). */
  originalUrl: string;
  /** Путь файла внутри filesDir; posix-разделители, без ведущего '/'. */
  localPath: string;
  /** MIME-тип от источника (для отдачи правильного Content-Type). */
  contentType: string;
  kind: ContentKind;
  status: ResourceStatus;
  isEditable: boolean;
  /** Размер файла на диске, байт. */
  bytes: number;
  etag: string | null;
  /** epoch ms из заголовка Last-Modified источника (если был). */
  lastModifiedRemote: number | null;
  /** epoch ms, когда содержимое последний раз подтверждено источником (скачано или 304). */
  lastFetchedAt: number;
  /** epoch ms, когда ссылки в файле были переписаны (второй проход краулера). */
  rewrittenAt: number | null;
  /** epoch ms последнего локального изменения (API редактирования или вручную). */
  editedAt: number | null;
}

/** Данные для вставки/обновления записи (без id). */
export type ResourceUpsert = Omit<ResourceRecord, 'id'>;

/** Успешный ответ источника: статус, заголовки и тело (уже прочитано в буфер). */
export interface UpstreamResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

/**
 * Правило подстановки (локальный слой, применяется при отдаче HTML из зеркала).
 * Контракт: правило НИКОГДА не меняет файл на диске и запись в БД ресурса —
 * только ответ клиенту; отдача помечается заголовком X-ELMS-Overrides.
 */
export type OverrideKind =
  /** Найти `find` и заменить на `replace` (во всём тексте или только в таблицах). */
  | 'replace_text'
  /** В строках таблицы, содержащих `rowContains`, заменить `find` → `replace`. */
  | 'replace_in_row'
  /** Скрыть целиком строки таблицы, содержащие `rowContains`. */
  | 'hide_row'
  /**
   * Оценка: в строке, где первая ячейка (дисциплина) содержит `rowContains`,
   * заменить текст ячейки оценки (вторая td, внутри <font>) на `replace`.
   */
  | 'grade'
  /**
   * Балл за контрольное мероприятие на странице текущих оценок
   * (stu.signs?p_mode=current): в строке, где первая td (Тема) содержит
   * `rowContains`, заменить содержимое td оценки (4-я, внутри <span> или
   * пустая) на `replace`.
   */
  | 'score';

export interface OverrideRecord {
  id: number;
  enabled: boolean;
  kind: OverrideKind;
  /** Человекочитаемое название правила. */
  name: string;
  /** Подстрока в original_url или local_path; пусто = все страницы. */
  scope: string;
  /** Что искать (текст или regex при isRegex). Пусто у hide_row. */
  find: string;
  /** Замена (не используется у hide_row). */
  replace: string;
  /** Текст, который должен встретиться в строке таблицы (replace_in_row, hide_row). */
  rowContains: string;
  isRegex: boolean;
  /** Применять только внутри <table> (default true) — не трогаем меню/скрипты. */
  onlyTables: boolean;
  /** Сколько раз правило сработало при отдаче. */
  hits: number;
  createdAt: number;
  updatedAt: number;
}

/** Поля правила, которые можно задавать при создании/обновлении. */
export type OverrideInput = Omit<OverrideRecord, 'id' | 'hits' | 'createdAt' | 'updatedAt'>;

export interface CrawlSettings {
  /** Максимум страниц (HTML) за один обход. */
  maxPages: number;
  /** Максимальная глубина ссылок от стартовой страницы. */
  maxDepth: number;
  /** Пауза между запросами к источнику, мс (вежливость). */
  delayMs: number;
}

export interface CrawlReport {
  startedAt: number;
  finishedAt: number;
  /** Сколько URL извлечено и рассмотрено (включая редиректы и ошибки). */
  visited: number;
  /** Сколько ресурсов сохранено на диск (HTML+CSS+JS+прочее). */
  saved: number;
  /** Сколько HTML-страниц среди сохранённых. */
  pages: number;
  redirects: number;
  errors: Array<{ url: string; reason: string }>;
  skippedFresh: number;
}

export interface SyncReport {
  startedAt: number;
  finishedAt: number;
  checked: number;
  skippedFresh: number;
  skippedEdited: number;
  /** Источник ответил 304 Not Modified — локальная копия актуальна. */
  revalidated: number;
  /** Источник отдал новое содержимое — файл перезаписан. */
  updated: number;
  errors: Array<{ url: string; reason: string }>;
}
