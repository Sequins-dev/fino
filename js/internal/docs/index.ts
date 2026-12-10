/**
 * internal:docs/index — SQLite incremental parse cache and FTS5 symbol index.
 *
 * Collocates all `docs.db` schema management, statement caching, transactional
 * parse-cache reads/writes, atomic index rebuilds, output manifest tracking,
 * and FTS5 symbol search into `DocsIndexStore`. Grouping each session's writes
 * into one transaction keeps durable sync counts bounded regardless of file or
 * symbol count.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { dirname } from '../../file/path.ts';
import * as sqlite from '../../database/sqlite.ts';
import { timeout } from 'internal:runtime/loop';
import {
  apiJsonPath,
  compareAscii,
  disambiguateModules,
  docsDbPath,
  docsDir,
  docsLockPath,
  expandDocInputs,
  extractModulesFromSource,
  foldedModulePath,
  normalizeDocPath,
  pathExists,
  readTextFile,
  resolveReExports,
  stripParsedModuleFields,
  writeTextFile,
  type ApiDoc,
  type CurrentDocFile,
  type DocFileKind,
  type DocInputMetadata,
  type DocInputs,
  type GuideDoc,
  type ParsedModuleDoc,
} from './extract.ts';
import {
  ApiDocModel,
  guideHref,
  guideId,
  guideSummary,
  guideTitle,
  parseGuideMarkdown,
} from './render.ts';

const fs = new DiskFileSystem();

export const SEARCH_LIMIT = 20;

export interface DocsStatement {
  run(...params: unknown[]): Promise<unknown>;
  all(...params: unknown[]): Promise<Array<Record<string, unknown>>>;
  finalize(): void;
}

export interface DocsDatabase {
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  prepare(sql: string): DocsStatement;
  close(): Promise<void>;
}

export interface CachedDocFile {
  path: string;
  kind: DocFileKind;
  includePrivate: boolean;
  mtimeMs: number;
  size: number;
  json: string;
}

export interface DocCacheOptions {
  shouldParseChanged?: (file: CurrentDocFile) => Promise<boolean>;
}

export interface SearchHit {
  id: string;
  kind: string;
  signature: string;
  /** bm25 rank; lower is a better match. */
  score: number;
  /** The package the hit came from, when searching packages. */
  source?: string;
}

const DOCS_INDEX_SCHEMA_STATEMENTS = `
  CREATE TABLE modules (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, source_module TEXT);
  CREATE TABLE guides (id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL, href TEXT NOT NULL, summary TEXT NOT NULL, doc TEXT NOT NULL);
  CREATE TABLE symbols (id TEXT PRIMARY KEY, module_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL, doc TEXT NOT NULL, location_line INTEGER, location_column INTEGER);
  CREATE TABLE aliases (symbol_id TEXT NOT NULL, alias TEXT NOT NULL);
  CREATE TABLE doc_blocks (symbol_id TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT, lang TEXT, meta TEXT, code TEXT, name TEXT, description TEXT);
  CREATE VIRTUAL TABLE docs_fts USING fts5(id UNINDEXED, name, kind, signature, doc);
`
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

const DOCS_CACHE_SCHEMA_STATEMENTS = `
  CREATE TABLE IF NOT EXISTS doc_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS doc_files (path TEXT NOT NULL, kind TEXT NOT NULL, include_private INTEGER NOT NULL, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (path, kind, include_private));
  CREATE TABLE IF NOT EXISTS doc_outputs (path TEXT PRIMARY KEY);
`
  .split(';')
  .map((statement) => statement.trim())
  .filter(Boolean);

// ---------------------------------------------------------------------------
// Collocated DocsIndexStore
// ---------------------------------------------------------------------------

/**
 * SQLite-backed incremental parse cache and FTS5 documentation index store.
 *
 * Replaces the procedural `DocsDatabase` helper set with one connection-scoped
 * owner that caches prepared statements, batches cache and index writes into
 * single transactions, and finalizes resources cleanly on `close()`.
 */
export class DocsIndexStore {
  #db: DocsDatabase;
  #statements = new Map<string, DocsStatement>();
  #closed = false;

  constructor(db: DocsDatabase) {
    this.#db = db;
  }

  static async open(dbPath: string, options: { readonly?: boolean } = {}): Promise<DocsIndexStore> {
    if (!sqlite.sqliteAvailable) throw new Error('fino doc: sqlite unavailable');
    if (options.readonly !== true) {
      await fs.mkdirRecursive(dirname(dbPath).toString());
    }
    const db = (await sqlite.Database.open(
      dbPath,
      options.readonly === true ? { readonly: true } : undefined,
    )) as DocsDatabase;
    return new DocsIndexStore(db);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const stmt of this.#statements.values()) {
      try {
        stmt.finalize();
      } catch {
        // Ignore double-finalize on close.
      }
    }
    this.#statements.clear();
    await this.#db.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Run a write statement, reusing its compiled form on this connection so an
   * index rebuild costs one native step per row rather than a compile as well.
   */
  async runStatement(sql: string, ...params: unknown[]): Promise<void> {
    let stmt = this.#statements.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#statements.set(sql, stmt);
    }
    await stmt.run(...params);
  }

  async ensureCacheSchema(): Promise<void> {
    for (const statement of DOCS_CACHE_SCHEMA_STATEMENTS) await this.#db.exec(statement);
    // OR IGNORE leaves an existing marker untouched instead of rewriting its page.
    await this.runStatement(
      'INSERT OR IGNORE INTO doc_meta VALUES (?, ?)',
      'cache_schema_version',
      '1',
    );
  }

  /**
   * Run `fn` in one transaction after ensuring the cache schema.
   *
   * Every SQLite page operation is a JS VFS callback that waits for this Realm
   * to be scheduled, and each autocommit statement is its own lock, journal,
   * sync, and unlock cycle. Grouping a session's statements into one commit
   * keeps callback count proportional to data written rather than statement count.
   */
  inCacheTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return this.#db.transaction(async () => {
      await this.ensureCacheSchema();
      return fn();
    });
  }

  async readInputMetadata(): Promise<DocInputMetadata | undefined> {
    const rows = await this.inCacheTransaction(async () => {
      const stmt = this.#db.prepare('SELECT key, value FROM doc_meta WHERE key IN (?, ?)');
      try {
        return await stmt.all('input_roots', 'type_roots');
      } finally {
        stmt.finalize();
      }
    });
    const byKey = new Map(rows.map((row) => [String(row.key), String(row.value)]));
    const files = JSON.parse(byKey.get('input_roots') ?? '[]') as unknown;
    const types = JSON.parse(byKey.get('type_roots') ?? '[]') as unknown;
    if (Array.isArray(files) && Array.isArray(types) && (files.length > 0 || types.length > 0)) {
      return {
        files: files.map(String),
        types: types.map(String),
      };
    }
    return undefined;
  }

  async storeInputMetadata(files: string[], types: string[]): Promise<void> {
    await this.runStatement(
      'INSERT OR REPLACE INTO doc_meta VALUES (?, ?)',
      'input_roots',
      JSON.stringify(files),
    );
    await this.runStatement(
      'INSERT OR REPLACE INTO doc_meta VALUES (?, ?)',
      'type_roots',
      JSON.stringify(types),
    );
  }

  async readCachedFiles(includePrivate: boolean): Promise<Map<string, CachedDocFile>> {
    const stmt = this.#db.prepare(
      'SELECT path, kind, include_private, mtime_ms, size, json FROM doc_files WHERE include_private = ?',
    );
    try {
      const rows = await stmt.all(includePrivate ? 1 : 0);
      return new Map(
        rows.map((row) => {
          const cached: CachedDocFile = {
            path: String(row.path),
            kind: String(row.kind) as DocFileKind,
            includePrivate: Number(row.include_private) === 1,
            mtimeMs: Number(row.mtime_ms),
            size: Number(row.size),
            json: String(row.json),
          };
          return [cached.path, cached];
        }),
      );
    } finally {
      stmt.finalize();
    }
  }

  async writeCachedFile(
    file: CurrentDocFile,
    includePrivate: boolean,
    json: string,
  ): Promise<void> {
    await this.runStatement(
      'INSERT OR REPLACE INTO doc_files VALUES (?, ?, ?, ?, ?, ?)',
      file.path,
      file.kind,
      includePrivate ? 1 : 0,
      file.mtimeMs,
      file.size,
      json,
    );
  }

  async deleteCachedFile(path: string, kind: DocFileKind, includePrivate: boolean): Promise<void> {
    await this.runStatement(
      'DELETE FROM doc_files WHERE path = ? AND kind = ? AND include_private = ?',
      path,
      kind,
      includePrivate ? 1 : 0,
    );
  }

  async replaceOutputManifest(outputs: Set<string>): Promise<void> {
    await this.#db.exec('DELETE FROM doc_outputs');
    for (const output of [...outputs].sort(compareAscii)) {
      await this.runStatement('INSERT INTO doc_outputs VALUES (?)', output);
    }
  }

  async extractDocs(
    inputs: DocInputs,
    includePrivate = false,
    options: DocCacheOptions = {},
  ): Promise<ApiDoc> {
    const current = await currentDocFiles(inputs);
    const currentKeys = new Set(current.map((file) => file.path));
    // Read the cache in one statement and write changes in one transaction
    // after parsing, so no SQLite lock is held while files are parsed.
    const cached = await this.inCacheTransaction(() => this.readCachedFiles(includePrivate));
    const stale = [...cached.values()].filter((cachedFile) => !currentKeys.has(cachedFile.path));
    const changed: Array<{ file: CurrentDocFile; json: string }> = [];
    const parsedModules: ParsedModuleDoc[] = [];
    const guides: GuideDoc[] = [];
    for (const file of current) {
      const cachedFile = cached.get(file.path);
      const fresh =
        cachedFile &&
        cachedFile.kind === file.kind &&
        cachedFile.mtimeMs === file.mtimeMs &&
        cachedFile.size === file.size;
      let json: string | undefined;
      if (fresh) {
        json = cachedFile.json;
      } else if (options.shouldParseChanged && !(await options.shouldParseChanged(file))) {
        json = cachedFile?.json;
      } else {
        json = JSON.stringify(await parseCurrentDocFile(file, includePrivate));
        changed.push({ file, json });
      }
      if (json === undefined) continue;
      const parsed = JSON.parse(json) as ParsedModuleDoc | ParsedModuleDoc[] | GuideDoc;
      if (file.kind === 'source') {
        const modules = Array.isArray(parsed) ? parsed : [parsed as ParsedModuleDoc];
        applySourceOutputPaths(modules, file);
        parsedModules.push(...modules);
      } else {
        guides.push(parsed as GuideDoc);
      }
    }
    if (stale.length > 0 || changed.length > 0) {
      await this.inCacheTransaction(async () => {
        for (const cachedFile of stale) {
          await this.deleteCachedFile(cachedFile.path, cachedFile.kind, includePrivate);
        }
        for (const { file, json } of changed) {
          await this.writeCachedFile(file, includePrivate, json);
        }
      });
    }
    disambiguateModules(parsedModules);
    resolveReExports(parsedModules, includePrivate);
    const visibleModules = includePrivate
      ? parsedModules
      : parsedModules.filter((moduleDoc) => !moduleDoc.internal);
    return {
      schemaVersion: 4,
      modules: visibleModules.map(stripParsedModuleFields),
      guides: guides.sort((a, b) => compareAscii(a.href, b.href)),
    };
  }

  /**
   * Atomically replace all index tables and FTS5 rows in one durable commit.
   *
   * Dropping and recreating tables invalidates prepared statements targeting
   * those tables, so cached statements for index tables are cleared before
   * repopulating.
   */
  async rebuildIndex(
    api: ApiDoc,
    alsoWrite?: (store: DocsIndexStore) => Promise<void>,
  ): Promise<void> {
    await this.inCacheTransaction(async () => {
      // Clear cached statements before dropping/recreating tables.
      for (const stmt of this.#statements.values()) {
        try {
          stmt.finalize();
        } catch {
          // Ignore already-finalized statement.
        }
      }
      this.#statements.clear();
      await this.#resetIndexTables();
      await this.#populateIndexTables(api);
      await alsoWrite?.(this);
    });
  }

  async #resetIndexTables(): Promise<void> {
    for (const table of ['docs_fts', 'doc_blocks', 'aliases', 'symbols', 'guides', 'modules']) {
      await this.#db.exec(`DROP TABLE IF EXISTS ${table}`);
    }
  }

  async #populateIndexTables(api: ApiDoc): Promise<void> {
    for (const statement of DOCS_INDEX_SCHEMA_STATEMENTS) await this.#db.exec(statement);
    for (const guide of api.guides ?? []) {
      await this.runStatement(
        'INSERT INTO guides VALUES (?, ?, ?, ?, ?, ?)',
        guide.id,
        guide.title,
        guide.path,
        guide.href,
        guide.summary,
        guide.text,
      );
      await this.runStatement(
        'INSERT INTO docs_fts (id, name, kind, signature, doc) VALUES (?, ?, ?, ?, ?)',
        guide.id,
        guide.title,
        'guide',
        guide.href,
        [guide.title, guide.summary, guide.path, guide.text].join('\n'),
      );
    }
    for (const moduleDoc of api.modules) {
      await this.runStatement(
        'INSERT INTO modules VALUES (?, ?, ?, ?)',
        moduleDoc.id ?? `module:${moduleDoc.name}`,
        moduleDoc.name,
        moduleDoc.path,
        moduleDoc.sourceModule ?? moduleDoc.name,
      );
      for (const symbol of ApiDocModel.from({ modules: [moduleDoc] }).flatten()) {
        const parentId = symbol.member
          ? (symbol.export.id ?? `${moduleDoc.name}.${symbol.export.name}`)
          : null;
        const docText = symbol.searchableText();
        await this.runStatement(
          'INSERT INTO symbols VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          symbol.id,
          moduleDoc.id ?? `module:${moduleDoc.name}`,
          parentId,
          symbol.name,
          symbol.kind,
          symbol.signatures.join('\n'),
          docText,
          BigInt(symbol.location.line),
          BigInt(symbol.location.column),
        );
        await this.runStatement(
          'INSERT INTO docs_fts (id, name, kind, signature, doc) VALUES (?, ?, ?, ?, ?)',
          symbol.id,
          symbol.name,
          symbol.kind,
          symbol.signatures.join('\n'),
          docText,
        );
        const aliases = symbol.member
          ? (symbol.member.aliases ?? [])
          : (symbol.export.aliases ?? []);
        for (const alias of aliases) {
          await this.runStatement('INSERT INTO aliases VALUES (?, ?)', symbol.id, alias);
        }
        let ordinal = 0;
        for (const block of symbol.doc.blocks ?? []) {
          await this.runStatement(
            'INSERT INTO doc_blocks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            symbol.id,
            BigInt(ordinal++),
            block.kind,
            block.text ?? '',
            block.lang ?? '',
            block.meta ?? '',
            block.code ?? '',
            block.name ?? '',
            block.description ?? '',
          );
        }
      }
    }
  }

  async searchHits(query: string): Promise<SearchHit[]> {
    const ftsQuery = toFtsQuery(query);
    if (!ftsQuery) return [];
    const stmt = this.#db.prepare(
      `SELECT id, kind, signature, bm25(docs_fts) AS score FROM docs_fts WHERE docs_fts MATCH ? ORDER BY score LIMIT ${SEARCH_LIMIT}`,
    );
    const rows = await stmt.all(ftsQuery).finally(() => stmt.finalize());
    return rows.map((row) => ({
      id: String(row.id),
      kind: String(row.kind),
      signature: String(row.signature),
      score: Number(row.score),
    }));
  }

  async search(query: string): Promise<string> {
    return renderSearchHits(await this.searchHits(query), query);
  }
}

// ---------------------------------------------------------------------------
// File scanning, locking, and project index workflows
// ---------------------------------------------------------------------------

export async function withDocsWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  await fs.mkdirRecursive(docsDir());
  const lockPath = docsLockPath();
  let acquired = false;
  const started = Date.now();
  while (!acquired) {
    try {
      await fs.mkdir(lockPath);
      acquired = true;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST') throw err;
      if (Date.now() - started > 1e4)
        throw new Error('fino doc: timed out waiting for docs index lock');
      await timeout(25);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      await fs.rmdir(lockPath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

async function currentDocFiles(inputs: DocInputs): Promise<CurrentDocFile[]> {
  const files: CurrentDocFile[] = [];
  for (const file of inputs.sourceFiles)
    files.push(await currentDocFile(file, 'source', inputs.outputPaths[normalizeDocPath(file)]));
  for (const file of inputs.guideFiles)
    files.push(await currentDocFile(file, 'guide', inputs.outputPaths[normalizeDocPath(file)]));
  return files.sort((a, b) => compareAscii(a.path, b.path) || compareAscii(a.kind, b.kind));
}

async function currentDocFile(
  file: string,
  kind: DocFileKind,
  outputPath?: string,
): Promise<CurrentDocFile> {
  const stat = await fs.lstat(file);
  const current: CurrentDocFile = {
    path: normalizeDocPath(file),
    file,
    kind,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
  if (outputPath !== undefined) current.outputPath = outputPath;
  return current;
}

async function parseCurrentDocFile(
  file: CurrentDocFile,
  includePrivate: boolean,
): Promise<ParsedModuleDoc[] | GuideDoc> {
  if (file.kind === 'source') return extractModulesFromSource(file.file, includePrivate);
  const parsed = parseGuideMarkdown(file.path, await readTextFile(file.file));
  const guidePath = parsed.virtualPath ?? file.outputPath ?? file.path;
  const guide: GuideDoc = {
    id: guideId(file.path),
    path: file.path,
    href: guideHref(guidePath),
    title: guideTitle(file.path, parsed.text),
    summary: guideSummary(parsed.text),
    text: parsed.text,
  };
  if (parsed.weight !== undefined) guide.weight = parsed.weight;
  return guide;
}

function applySourceOutputPaths(modules: ParsedModuleDoc[], file: CurrentDocFile): void {
  if (file.outputPath === undefined) return;
  const outputPath = foldedModulePath(file.outputPath);
  for (const moduleDoc of modules) {
    if (moduleDoc.outputPath === undefined) moduleDoc.outputPath = outputPath;
  }
}

export async function readApi(path: string): Promise<ApiDoc> {
  return JSON.parse(await readTextFile(path)) as ApiDoc;
}

export async function readExistingApiJson(): Promise<ApiDoc | undefined> {
  const path = apiJsonPath();
  if (!(await pathExists(path))) return undefined;
  return readApi(path);
}

export async function readDocInputMetadata(): Promise<DocInputMetadata | undefined> {
  if (sqlite.sqliteAvailable && (await pathExists(docsDbPath()))) {
    const store = await DocsIndexStore.open(docsDbPath());
    try {
      const metadata = await store.readInputMetadata();
      if (metadata !== undefined) return metadata;
    } finally {
      await store.close();
    }
  }
  const existingApi = await readExistingApiJson();
  if (
    existingApi?.input &&
    Array.isArray(existingApi.input.files) &&
    Array.isArray(existingApi.input.types)
  ) {
    return {
      files: existingApi.input.files.map(String),
      types: existingApi.input.types.map(String),
    };
  }
  return undefined;
}

export async function discoverProjectDocInputs(): Promise<DocInputs> {
  const metadata = await readDocInputMetadata();
  const inputs = await expandDocInputs(metadata?.files ?? []);
  const typeInputs = await expandDocInputs(metadata?.types ?? []);
  inputs.sourceFiles = [...new Set([...inputs.sourceFiles, ...typeInputs.sourceFiles])].sort(
    compareAscii,
  );
  inputs.guideFiles = [...new Set([...inputs.guideFiles, ...typeInputs.guideFiles])].sort(
    compareAscii,
  );
  inputs.outputPaths = {
    ...inputs.outputPaths,
    ...typeInputs.outputPaths,
  };
  return inputs;
}

export async function extractDocs(inputs: DocInputs, includePrivate = false): Promise<ApiDoc> {
  const parsedModules: ParsedModuleDoc[] = [];
  const guides: GuideDoc[] = [];
  for (const file of await currentDocFiles(inputs)) {
    const parsed = await parseCurrentDocFile(file, includePrivate);
    if (file.kind === 'source') {
      const modules = parsed as ParsedModuleDoc[];
      applySourceOutputPaths(modules, file);
      parsedModules.push(...modules);
    } else {
      guides.push(parsed as GuideDoc);
    }
  }
  disambiguateModules(parsedModules);
  resolveReExports(parsedModules, includePrivate);
  const visibleModules = includePrivate
    ? parsedModules
    : parsedModules.filter((moduleDoc) => !moduleDoc.internal);
  return {
    schemaVersion: 4,
    modules: visibleModules.map(stripParsedModuleFields),
    guides: guides.sort((a, b) => compareAscii(a.href, b.href)),
  };
}

export async function extractDocsCached(
  inputs: DocInputs,
  includePrivate = false,
  options: DocCacheOptions = {},
): Promise<ApiDoc> {
  if (!sqlite.sqliteAvailable) return extractDocs(inputs, includePrivate);
  const store = await DocsIndexStore.open(docsDbPath());
  try {
    return await store.extractDocs(inputs, includePrivate, options);
  } finally {
    await store.close();
  }
}

export async function writeSqliteIndex(
  api: ApiDoc,
  dbPath: string,
  alsoWrite?: (store: DocsIndexStore) => Promise<void>,
): Promise<string> {
  const store = await DocsIndexStore.open(dbPath);
  try {
    await store.rebuildIndex(api, alsoWrite);
    return `Wrote ${dbPath}`;
  } finally {
    await store.close();
  }
}

export async function ensureApiJson(): Promise<ApiDoc> {
  const path = apiJsonPath();
  const inputs = await discoverProjectDocInputs();
  if (inputs.sourceFiles.length === 0 && inputs.guideFiles.length === 0) {
    throw new Error(
      'fino doc search: no prior doc build found; run `fino doc build <files...>` first',
    );
  }
  const api = await extractDocsCached(inputs);
  ApiDocModel.from(api).disambiguateGuideOutputPaths();
  const metadata = await readDocInputMetadata();
  if (metadata) api.input = metadata;
  await fs.mkdirRecursive(docsDir());
  await writeTextFile(path, JSON.stringify(api, null, 2) + '\n');
  return api;
}

async function ensureDocsDbWhileLocked(): Promise<string> {
  const dbPath = docsDbPath();
  if (await pathExists(dbPath)) return dbPath;
  const api = await ensureApiJson();
  await writeSqliteIndex(api, dbPath);
  return dbPath;
}

async function refreshDocsDbForQueryWhileLocked(query: string): Promise<string> {
  const dbPath = docsDbPath();
  const api = await refreshDocsForQuery(query);
  await writeSqliteIndex(api, dbPath);
  return dbPath;
}

export async function refreshDocsForQuery(query: string): Promise<ApiDoc> {
  const inputs = await discoverProjectDocInputs();
  if (inputs.sourceFiles.length === 0 && inputs.guideFiles.length === 0) {
    throw new Error(
      'fino doc search: no prior doc build found; run `fino doc build <files...>` first',
    );
  }
  const terms = docQueryTerms(query);
  const api = await extractDocsCached(inputs, false, {
    shouldParseChanged: (file) => docFileContainsAnyTerm(file.file, terms),
  });
  const metadata = await readDocInputMetadata();
  if (metadata) api.input = metadata;
  await fs.mkdirRecursive(docsDir());
  await writeTextFile(apiJsonPath(), JSON.stringify(api, null, 2) + '\n');
  return api;
}

export function docQueryTerms(query: string): string[] {
  const out = new Set<string>();
  const add = (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (normalized) out.add(normalized);
  };
  add(query);
  for (const token of query.split(/\s+/)) {
    add(token);
    const parts = token.split('.').filter(Boolean);
    for (let index = 0; index < parts.length; index++) add(parts.slice(index).join('.'));
    if (parts.length > 0) add(parts[parts.length - 1]!);
  }
  return [...out].sort((a, b) => b.length - a.length || compareAscii(a, b));
}

export async function docFileContainsAnyTerm(path: string, terms: string[]): Promise<boolean> {
  if (terms.length === 0) return false;
  const text = (await readTextFile(path)).toLowerCase();
  return terms.some((term) => text.includes(term));
}

export function toFtsQuery(query: string): string {
  return query
    .split(/\s+/)
    .map((token) => token.replace(/[^A-Za-z0-9_:.*-]/g, ''))
    .filter(Boolean)
    .join(' ');
}

export function renderSearchHits(hits: SearchHit[], query: string): string {
  if (hits.length === 0) return `No results for ${query}\n`;
  return (
    hits
      .map((hit) => {
        const label = hit.source === undefined ? hit.id : `${hit.source} ${hit.id}`;
        return `${label} (${hit.kind})\n  ${hit.signature}`;
      })
      .join('\n') + '\n'
  );
}

export function isNoResults(output: string, query: string): boolean {
  return output === `No results for ${query}\n`;
}

export async function searchSqliteHits(dbPath: string, query: string): Promise<SearchHit[]> {
  if (!sqlite.sqliteAvailable) throw new Error('fino doc search: sqlite unavailable');
  const store = await DocsIndexStore.open(dbPath, { readonly: true });
  try {
    return await store.searchHits(query);
  } finally {
    await store.close();
  }
}

export async function searchSqlite(dbPath: string, query: string): Promise<string> {
  return renderSearchHits(await searchSqliteHits(dbPath, query), query);
}

export function searchProjectDocs(query: string): Promise<string> {
  // SQLite index builds replace their schema in place, so readers must share
  // the same cross-process lock as writers until their statements are closed.
  return withDocsWriteLock(async () => {
    const existingDbPath = docsDbPath();
    if (await pathExists(existingDbPath)) {
      try {
        const existing = await searchSqlite(existingDbPath, query);
        if (!isNoResults(existing, query)) return existing;
      } catch {
        // Fall through to refresh/rebuild below.
      }
    }
    const dbPath = (await pathExists(existingDbPath))
      ? await refreshDocsDbForQueryWhileLocked(query)
      : await ensureDocsDbWhileLocked();
    return searchSqlite(dbPath, query);
  });
}
