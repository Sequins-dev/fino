/**
 * internal:docs/extract — TypeScript AST documentation extractor and core doc models.
 *
 * Parses TypeScript/JavaScript sources and ambient declaration files, extracts
 * module and symbol doc comments into markdown-first blocks, formats and wraps
 * declaration signatures, maps OXC UTF-8 byte offsets to UTF-16 string indices,
 * resolves re-export graphs, and provides collocated `DocBlockModel` and
 * `ModuleDocModel` wrappers around the portable JSON doc records.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { basename, dirname, pathToFileUrl, resolve } from '../../file/path.ts';
import { cwd } from '../../process.ts';
import {
  format as formatTypeScript,
  parse as parseTypeScript,
  type ParseComment,
} from '../../format/typescript.ts';
import { Scanner } from '../../parsing/scanner.ts';
import { discoverSourceFiles, hasGlobSyntax } from 'internal:tooling/files';

const fs = new DiskFileSystem();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DOCS_DIR_NAME = 'docs';
export const API_JSON_NAME = 'api.json';
export const DOCS_DB_NAME = 'docs.db';
export const DOCS_LOCK_DIR_NAME = '.docs.lock';
const SIGNATURE_WRAP_COLUMN = 100;

export interface DocTag {
  name: string;
  value: string;
}

export interface DocBlockItem {
  kind: string;
  text?: string;
  lang?: string;
  meta?: string;
  code?: string;
  hiddenCode?: string;
  name?: string;
  description?: string;
}

export interface DocBlock {
  text: string;
  tags: DocTag[];
  blocks?: DocBlockItem[];
}

export interface Location {
  line: number;
  column: number;
}

export interface ReExportDoc {
  mode: 'inline' | 'link';
  sourceModule: string;
  sourceName: string;
  sourceId?: string;
}

export interface ReExportSpec {
  source: string;
  exportedName: string;
  sourceName: string;
  namespace?: boolean;
  all?: boolean;
}

export interface DocMember {
  id?: string;
  name: string;
  kind: string;
  signature: string;
  signatures?: string[];
  aliases?: string[];
  reExport?: ReExportDoc;
  doc: DocBlock;
  location: Location;
}

export interface DocExport extends DocMember {
  members: DocMember[];
}

export interface ModuleDoc {
  id?: string;
  path: string;
  name: string;
  sourceModule?: string;
  outputPath?: string;
  doc: DocBlock;
  exports: DocExport[];
}

export interface GuideDoc {
  id: string;
  path: string;
  href: string;
  title: string;
  summary: string;
  text: string;
  weight?: number;
}

export interface ParsedModuleDoc extends ModuleDoc {
  internal: boolean;
  reExports: ReExportSpec[];
  reExportsResolved?: boolean;
}

export interface DocInputMetadata {
  files: string[];
  types: string[];
}

export interface ApiDoc {
  schemaVersion?: number;
  input?: DocInputMetadata;
  modules: ModuleDoc[];
  guides?: GuideDoc[];
}

export type DocFileKind = 'source' | 'guide';

export interface CurrentDocFile {
  path: string;
  file: string;
  kind: DocFileKind;
  outputPath?: string;
  mtimeMs: number;
  size: number;
}

export interface DocInputs {
  sourceFiles: string[];
  guideFiles: string[];
  outputPaths: Record<string, string>;
}

export interface ExpandedDocFile {
  file: string;
  outputPath?: string;
}

type AstNode = Record<string, any>;

const stringOffsetCache = new Map<string, number[]>();

// ---------------------------------------------------------------------------
// Collocated DocBlockModel and ModuleDocModel
// ---------------------------------------------------------------------------

/**
 * Rich model around a portable {@link DocBlock} record.
 *
 * Collocates comment parsing, tag lookup, summary extraction, reference link
 * collection, cloning, and Markdown rendering while serializing back to the
 * plain JSON `DocBlock` shape via `toJSON()`.
 */
export class DocBlockModel implements DocBlock {
  text: string;
  tags: DocTag[];
  blocks: DocBlockItem[];

  constructor(text = '', tags: DocTag[] = [], blocks: DocBlockItem[] = []) {
    this.text = text;
    this.tags = tags;
    this.blocks = blocks;
  }

  static empty(): DocBlockModel {
    return new DocBlockModel('', [], []);
  }

  static from(doc: DocBlock): DocBlockModel {
    if (doc instanceof DocBlockModel) return doc;
    return new DocBlockModel(doc.text, doc.tags, doc.blocks ?? []);
  }

  static parseComment(comment: ParseComment): DocBlockModel {
    const lines = docCommentLines(comment.text);
    const textLines: string[] = [];
    const tags: DocTag[] = [];
    const freeLines: string[] = [];
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      if (line.startsWith('@')) {
        const tag = parseDocTag(line);
        if (tag) tags.push(tag);
        continue;
      }
      const visibleLine = stripInlineDirective(line);
      if (visibleLine.trim() === '' && line.trim() !== '') continue;
      textLines.push(visibleLine);
      freeLines.push(visibleLine);
    }
    return new DocBlockModel(trimJoinLines(textLines), tags, blocksForFreeText(freeLines));
  }

  hasTag(name: string): boolean {
    return this.tags.some((tag) => tag.name === name);
  }

  clone(): DocBlock {
    return {
      text: this.text,
      tags: this.tags.map((tag) => ({ ...tag })),
      blocks: this.blocks.map((block) => ({ ...block })),
    };
  }

  firstSummary(maxLen = 180): string {
    const paragraph = this.blocks.find((block) => block.kind === 'paragraph' && block.text);
    const text =
      String(paragraph?.text ?? this.text ?? '')
        .trim()
        .split(/\n\s*\n/)[0] ?? '';
    return text.length > maxLen ? text.slice(0, maxLen - 3).trimEnd() + '...' : text;
  }

  collectMarkdownReferences(): Record<string, string> {
    const references: Record<string, string> = {};
    const collect = (text: string) => {
      for (const match of text.matchAll(/^\s*\[([^\]]+)\]:\s*(\S+)(?:\s+.*)?$/gm)) {
        references[match[1]!.trim().replace(/\s+/g, ' ').toLowerCase()] = match[2]!;
      }
    };
    collect(this.text ?? '');
    for (const block of this.blocks) {
      if (block.text) collect(block.text);
      if (block.description) collect(block.description);
    }
    return references;
  }

  toMarkdownLines(): string[] {
    const lines: string[] = [];
    if (this.blocks.length === 0) {
      if (this.text.length > 0) lines.push(this.text);
      return lines;
    }
    for (const block of this.blocks) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      if (block.kind === 'paragraph' && block.text) {
        lines.push(block.text);
      } else if (block.kind === 'code') {
        lines.push('```' + (block.lang ?? ''));
        lines.push(block.code ?? '');
        lines.push('```');
      } else if (block.kind === 'example') {
        const lang = block.lang || 'ts';
        lines.push('```' + lang + (block.meta ? ' ' + block.meta : ''));
        lines.push(block.code ?? '');
        lines.push('```');
      } else if (block.kind === 'param') {
        lines.push(
          block.name
            ? `Parameter \`${block.name}\`: ${block.description ?? ''}`.trimEnd()
            : `Parameter: ${block.description ?? ''}`.trimEnd(),
        );
      } else if (block.kind === 'returns') {
        lines.push(block.description ? `Returns: ${block.description}` : 'Returns.');
      } else if (block.kind === 'throws') {
        lines.push(block.description ? `Throws: ${block.description}` : 'Throws.');
      } else if (block.description) {
        lines.push(block.description);
      }
    }
    return lines;
  }

  toJSON(): DocBlock {
    return {
      text: this.text,
      tags: this.tags,
      blocks: this.blocks,
    };
  }
}

/**
 * Rich model around a {@link ModuleDoc} / {@link ParsedModuleDoc} record.
 *
 * Collocates overload grouping, deterministic symbol ID assignment, symbol ID
 * rewriting after module disambiguation, and output href computation.
 */
export class ModuleDocModel {
  readonly record: ModuleDoc;

  constructor(record: ModuleDoc) {
    this.record = record;
  }

  static from(record: ModuleDoc): ModuleDocModel {
    return new ModuleDocModel(record);
  }

  get isAmbient(): boolean {
    return typeof this.record.sourceModule === 'string' && this.record.sourceModule.includes(':');
  }

  href(): string {
    return moduleHref(this.record);
  }

  groupOverloads(): this {
    groupOverloads(this.record.exports);
    return this;
  }

  assignDocIds(): this {
    assignDocIds(this.record);
    return this;
  }

  rewriteSymbolIds(oldName: string, newName: string): this {
    rewriteSymbolIds(this.record, oldName, newName);
    return this;
  }

  toPublicDoc(): ModuleDoc {
    return stripParsedModuleFields(this.record as ParsedModuleDoc);
  }
}

// ---------------------------------------------------------------------------
// Path, filesystem, and sorting utilities
// ---------------------------------------------------------------------------

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function readTextFile(path: string): Promise<string> {
  return textDecoder.decode(await fs.readFile(path));
}

export async function writeTextFile(path: string, text: string): Promise<void> {
  await fs.writeFile(path, textEncoder.encode(text));
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await fs.entry(path)).isDirectory();
  } catch {
    return false;
  }
}

export function docsDir(): string {
  return resolve(cwd(), DOCS_DIR_NAME).toString();
}

export function apiJsonPath(): string {
  return resolve(docsDir(), API_JSON_NAME).toString();
}

export function docsDbPath(): string {
  return resolve(docsDir(), DOCS_DB_NAME).toString();
}

export function docsLockPath(): string {
  return resolve(docsDir(), DOCS_LOCK_DIR_NAME).toString();
}

export function normalizePath(path: string): string {
  if (path.startsWith('/')) return path;
  if (path.startsWith('./') || path.startsWith('../')) return resolve(cwd(), path).toString();
  return path;
}

export function normalizeModuleSpecifier(path: string): string {
  if (path.startsWith('file://')) return path;
  if (path.startsWith('/')) return pathToFileUrl(path);
  if (path.startsWith('./') || path.startsWith('../')) return pathToFileUrl(`${cwd()}/${path}`);
  if (path.includes(':')) return path;
  return pathToFileUrl(`${cwd()}/./${path}`);
}

export function projectRelativePath(path: string): string {
  let value = path.startsWith('file://') ? path.slice('file://'.length) : path;
  value = value.replace(/\/\.\//g, '/');
  if (value.startsWith('./')) value = value.slice(2);
  const root = cwd().replace(/\/+$/, '');
  if (value === root) return '.';
  if (value.startsWith(root + '/')) return value.slice(root.length + 1);
  return value;
}

export function normalizeDocPath(path: string): string {
  return projectRelativePath(path)
    .replace(/\\/g, '/')
    .replace(/\/\.\//g, '/')
    .replace(/^\.\//, '');
}

export function normalizeRelativePath(path: string): string {
  const out: string[] = [];
  const scanner = new Scanner(path, {
    encoding: 'utf-8',
    format: 'doc-path',
  });
  while (!scanner.done) {
    const start = scanner.mark();
    scanner.eatUntil((code) => code === 47);
    const part = scanner.text(start);
    scanner.eatChar('/');
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

export function foldedModulePath(path: string): string {
  const withoutExtension = normalizeDocPath(path)
    .replace(/\.d\.ts$/i, '')
    .replace(/\.(m?ts|m?js)$/i, '');
  return withoutExtension.replace(/\/index$/i, '');
}

export function moduleHref(moduleDoc: ModuleDoc): string {
  const path = moduleDoc.outputPath
    ? normalizeDocPath(moduleDoc.outputPath)
    : foldedModulePath(moduleDoc.path);
  return `${path || moduleDoc.name}.html`;
}

/** Drop a module source extension, including the `.d` of a declaration file. */
export function stripSourceExtension(path: string): string {
  return path.replace(/(?:\.d)?\.[cm]?[jt]s$/i, '');
}

export function signaturesOf(item: { signature: string; signatures?: string[] }): string[] {
  if (Array.isArray(item.signatures) && item.signatures.length > 0) return item.signatures;
  return item.signature ? [item.signature] : [];
}

export function isDocsOutputPath(path: string): boolean {
  return (
    path === DOCS_DIR_NAME ||
    path.startsWith(`${DOCS_DIR_NAME}/`) ||
    path.includes(`/${DOCS_DIR_NAME}/`)
  );
}

export function isMarkdownPath(path: string): boolean {
  return /\.md$/i.test(path);
}

export function isRootReadmePath(path: string): boolean {
  return path.replace(/\\/g, '/') === 'README.md';
}

export function isSourcePath(path: string): boolean {
  return /\.(m?ts|m?js)$/i.test(path);
}

// ---------------------------------------------------------------------------
// Input discovery
// ---------------------------------------------------------------------------

export async function expandInputs(rawFiles: unknown): Promise<string[]> {
  const files = Array.isArray(rawFiles) ? rawFiles.map(String) : [];
  if (files.length === 0) return [];
  return discoverSourceFiles(files, {
    extensions: ['ts', 'js', 'mjs'],
    walkCwdWhenEmpty: false,
    throwOnEmptyGlob: false,
    missingInput: 'passthrough',
    filterExplicitFiles: false,
    filterGlobs: false,
    preserveExplicitPaths: true,
  });
}

async function expandDocInput(arg: string): Promise<string[]> {
  return discoverSourceFiles([arg], {
    match: (path) => isSourcePath(path) || isMarkdownPath(path),
    walkCwdWhenEmpty: false,
    throwOnEmptyGlob: false,
    missingInput: 'passthrough',
    filterExplicitFiles: false,
    filterGlobs: false,
    preserveExplicitPaths: true,
  });
}

async function expandDocInputFiles(arg: string): Promise<ExpandedDocFile[]> {
  const isGlob = hasGlobSyntax(arg);
  const absolute = normalizePath(arg);
  const dir = !isGlob && (await isDirectory(absolute));
  const files = await expandDocInput(arg);
  if (!dir) return files.map((file) => ({ file }));
  return files.map((file) => ({
    file,
    outputPath: docPathRelativeToBase(file, absolute),
  }));
}

export async function expandDocInputs(rawFiles: unknown): Promise<DocInputs> {
  const files = Array.isArray(rawFiles) ? rawFiles.map(String) : [];
  const expanded: ExpandedDocFile[] = [];
  for (const file of files) expanded.push(...(await expandDocInputFiles(file)));
  return splitDocInputs(expanded);
}

export async function docDiscoveryRoots(rawFiles: unknown): Promise<string[]> {
  const files = Array.isArray(rawFiles) ? rawFiles.map(String) : [];
  const roots: string[] = [];
  for (const file of files) {
    if (hasGlobSyntax(file)) {
      roots.push(file);
      continue;
    }
    const absolute = normalizePath(file);
    if (await isDirectory(absolute)) {
      roots.push(file);
      continue;
    }
    const dir = dirname(file).toString();
    roots.push(dir === '' ? '.' : dir);
  }
  return [...new Set(roots)].sort(compareAscii);
}

export function splitDocInputs(files: ExpandedDocFile[]): DocInputs {
  const sourceFiles: string[] = [];
  const guideFiles: string[] = [];
  const outputPaths: Record<string, string> = {};
  for (const entry of files) {
    const file = entry.file;
    const path = normalizeDocPath(file);
    if (isDocsOutputPath(path)) continue;
    if (isMarkdownPath(path)) {
      if (!isRootReadmePath(path)) guideFiles.push(file);
    } else if (isSourcePath(path)) {
      sourceFiles.push(file);
    }
    if (entry.outputPath !== undefined && (isMarkdownPath(path) || isSourcePath(path))) {
      outputPaths[path] = entry.outputPath;
    }
  }
  return {
    sourceFiles: [...new Set(sourceFiles)].sort(compareAscii),
    guideFiles: [...new Set(guideFiles)].sort(compareAscii),
    outputPaths,
  };
}

export function docPathRelativeToBase(file: string, base: string): string {
  const path = normalizeDocPath(file);
  const root = normalizeDocPath(base).replace(/\/+$/, '');
  if (!root || root === '.') return path;
  if (path === root) return basename(path);
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

// ---------------------------------------------------------------------------
// AST extraction
// ---------------------------------------------------------------------------

export async function extractModulesFromSource(
  path: string,
  includePrivate: boolean,
): Promise<ParsedModuleDoc[]> {
  const source = await readTextFile(path);
  const parsed = parseTypeScript(source, {
    filename: path,
    tokens: true,
  });
  if (!parsed.ok) {
    throw new Error(
      `failed to parse ${path}:\n${parsed.errors.map((error) => error.message).join('\n')}`,
    );
  }
  const comments = parsed.comments;
  const body = Array.isArray(parsed.ast?.body) ? (parsed.ast.body as AstNode[]) : [];
  const ambientModules = collectAmbientModules(path, body, comments, source, includePrivate);
  if (ambientModules.length > 0) return ambientModules;
  return [extractModuleFromBody(path, body, comments, source, includePrivate)];
}

export function extractModuleFromBody(
  path: string,
  body: AstNode[],
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): ParsedModuleDoc {
  const locals = collectLocalBindings(body, comments, source, includePrivate);
  const exports: DocExport[] = [];
  const reExports: ReExportSpec[] = [];
  for (const statement of body) {
    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.source?.value) reExports.push(...collectReExportSpecs(statement));
      else collectNamedExport(exports, statement, comments, locals, source, includePrivate);
    } else if (statement.type === 'ExportAllDeclaration') {
      reExports.push(...collectReExportSpecs(statement));
    } else if (statement.type === 'ExportDefaultDeclaration') {
      const item = collectDeclarationExport(
        statement.declaration,
        statement,
        comments,
        source,
        includePrivate,
        'default',
      );
      if (item) exports.push(item);
    }
  }
  const moduleName = stripSourceExtension(basename(path)) || 'module';
  const moduleDocBlock =
    firstJsdocBefore(comments, body[0]?.start ?? Number.MAX_SAFE_INTEGER, source) ?? emptyDoc();
  const moduleDoc: ParsedModuleDoc = {
    id: `module:${moduleName}`,
    path: projectRelativePath(path),
    name: moduleName,
    sourceModule: moduleName,
    doc: moduleDocBlock,
    exports,
    internal: hasDocTag(moduleDocBlock, 'internal'),
    reExports,
  };
  const model = ModuleDocModel.from(moduleDoc);
  model.groupOverloads().assignDocIds();
  return moduleDoc;
}

export function collectAmbientModules(
  path: string,
  body: AstNode[],
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): ParsedModuleDoc[] {
  const modules: ParsedModuleDoc[] = [];
  for (const statement of body) {
    if (statement.type !== 'TSModuleDeclaration') continue;
    const specifier = ambientModuleSpecifier(statement);
    const moduleBody = Array.isArray(statement.body?.body)
      ? (statement.body.body as AstNode[])
      : [];
    if (!specifier || moduleBody.length === 0) continue;
    const moduleName = ambientModuleDocName(specifier);
    const moduleDocBlock = docForSpan(comments, statement.start, source) ?? emptyDoc();
    if (!includePrivate && hasDocTag(moduleDocBlock, 'internal')) {
      modules.push({
        id: `module:${moduleName}`,
        path: projectRelativePath(path),
        name: moduleName,
        sourceModule: specifier,
        outputPath: ambientModuleOutputPath(specifier),
        doc: moduleDocBlock,
        exports: [],
        internal: true,
        reExports: [],
      });
      continue;
    }
    const moduleDoc = extractModuleFromBody(path, moduleBody, comments, source, includePrivate);
    moduleDoc.id = `module:${moduleName}`;
    moduleDoc.path = projectRelativePath(path);
    moduleDoc.name = moduleName;
    moduleDoc.sourceModule = specifier;
    moduleDoc.outputPath = ambientModuleOutputPath(specifier);
    moduleDoc.doc = moduleDocBlock;
    moduleDoc.internal = hasDocTag(moduleDocBlock, 'internal');
    assignDocIds(moduleDoc);
    modules.push(moduleDoc);
  }
  return modules;
}

function ambientModuleSpecifier(statement: AstNode): string | undefined {
  const id = statement.id;
  const value = id?.value;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function ambientModuleDocName(specifier: string): string {
  if (specifier.startsWith('fino:')) return specifier.slice('fino:'.length);
  return specifier.replace(/:/g, '/');
}

function ambientModuleOutputPath(specifier: string): string {
  return ambientModuleDocName(specifier).replace(/[^A-Za-z0-9_./-]+/g, '-');
}

function collectLocalBindings(
  body: AstNode[],
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): Map<string, DocExport> {
  const locals = new Map<string, DocExport>();
  for (const statement of body) {
    const declarations = localDeclarations(statement, comments, source, includePrivate);
    for (const item of declarations) locals.set(item.name, item);
  }
  return locals;
}

function localDeclarations(
  statement: AstNode,
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): DocExport[] {
  const out: DocExport[] = [];
  if (
    statement.type === 'FunctionDeclaration' ||
    statement.type === 'TSDeclareFunction' ||
    statement.type === 'ClassDeclaration' ||
    statement.type === 'TSInterfaceDeclaration' ||
    statement.type === 'TSTypeAliasDeclaration' ||
    statement.type === 'TSEnumDeclaration'
  ) {
    const item = collectDeclarationExport(statement, statement, comments, source, includePrivate);
    if (item) out.push(item);
  } else if (statement.type === 'VariableDeclaration') {
    out.push(
      ...collectVariableExports(statement, statement, comments, source, false, includePrivate),
    );
  }
  return out;
}

function collectNamedExport(
  exports: DocExport[],
  statement: AstNode,
  comments: ParseComment[],
  locals: Map<string, DocExport>,
  source: string,
  includePrivate: boolean,
): void {
  if (statement.declaration) {
    if (statement.declaration.type === 'VariableDeclaration') {
      exports.push(
        ...collectVariableExports(
          statement.declaration,
          statement,
          comments,
          source,
          true,
          includePrivate,
          locals,
        ),
      );
      return;
    }
    const item = collectDeclarationExport(
      statement.declaration,
      statement,
      comments,
      source,
      includePrivate,
    );
    if (item) exports.push(item);
    return;
  }
  for (const specifier of statement.specifiers ?? []) {
    const localName = specifier.local?.name;
    const exportedName = specifier.exported?.name ?? specifier.exported?.value ?? localName;
    const local = localName ? locals.get(localName) : undefined;
    if (!local || !exportedName) continue;
    const item = cloneExport(local);
    item.name = exportedName;
    exports.push(item);
  }
}

function collectReExportSpecs(statement: AstNode): ReExportSpec[] {
  const source = String(statement.source?.value ?? '');
  if (!source) return [];
  if (statement.type === 'ExportAllDeclaration') {
    const exportedName = statement.exported?.name ?? statement.exported?.value;
    if (exportedName)
      return [
        {
          source,
          exportedName,
          sourceName: '*',
          namespace: true,
        },
      ];
    return [
      {
        source,
        exportedName: '*',
        sourceName: '*',
        all: true,
      },
    ];
  }
  const out: ReExportSpec[] = [];
  for (const specifier of statement.specifiers ?? []) {
    if (specifier.type === 'ExportNamespaceSpecifier') {
      const exportedName = specifier.exported?.name ?? specifier.exported?.value;
      if (exportedName)
        out.push({
          source,
          exportedName,
          sourceName: '*',
          namespace: true,
        });
      continue;
    }
    const sourceName = specifier.local?.name ?? specifier.local?.value;
    const exportedName = specifier.exported?.name ?? specifier.exported?.value ?? sourceName;
    if (!sourceName || !exportedName) continue;
    out.push({
      source,
      exportedName,
      sourceName,
    });
  }
  return out;
}

function collectDeclarationExport(
  declaration: AstNode | undefined,
  owner: AstNode,
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
  forcedName?: string,
): DocExport | undefined {
  if (!declaration) return undefined;
  const name = forcedName ?? declaration.id?.name;
  if (!name) return undefined;
  const doc = docForNode(comments, owner, declaration, source);
  if (!includePrivate && hasDocTag(doc, 'internal')) return undefined;
  if (declaration.type === 'FunctionDeclaration' || declaration.type === 'TSDeclareFunction') {
    return exportDoc(
      name,
      'function',
      functionSignature(owner, declaration, source),
      doc,
      locationFor(source, owner.start ?? declaration.start),
      [],
      declaration.type === 'TSDeclareFunction',
    );
  }
  if (declaration.type === 'ClassDeclaration') {
    return exportDoc(
      name,
      'class',
      classSignature(owner, declaration, source),
      doc,
      locationFor(source, owner.start ?? declaration.start),
      classMembers(declaration, comments, source, includePrivate),
    );
  }
  if (declaration.type === 'TSInterfaceDeclaration') {
    return exportDoc(
      name,
      'interface',
      interfaceSignature(owner, declaration, source),
      doc,
      locationFor(source, owner.start ?? declaration.start),
      interfaceMembers(declaration, comments, source, includePrivate),
    );
  }
  if (declaration.type === 'TSTypeAliasDeclaration') {
    return exportDoc(
      name,
      'type',
      statementSignature(owner, declaration, source),
      doc,
      locationFor(source, owner.start ?? declaration.start),
    );
  }
  if (declaration.type === 'TSEnumDeclaration') {
    return exportDoc(
      name,
      'enum',
      enumSignature(owner, declaration, source),
      doc,
      locationFor(source, owner.start ?? declaration.start),
    );
  }
  return undefined;
}

function collectVariableExports(
  declaration: AstNode,
  owner: AstNode,
  comments: ParseComment[],
  source: string,
  _exported: boolean,
  includePrivate: boolean,
  locals: Map<string, DocExport> = new Map(),
): DocExport[] {
  const out: DocExport[] = [];
  const kind = declaration.kind ?? 'const';
  for (const declarator of declaration.declarations ?? []) {
    const name = bindingName(declarator.id);
    if (!name) continue;
    const doc = docForNode(comments, owner, declarator, source);
    if (!includePrivate && hasDocTag(doc, 'internal')) continue;
    const end =
      declarator.id?.typeAnnotation?.end ??
      declarator.init?.start ??
      declarator.id?.end ??
      declarator.end;
    const prefix = `${kind} `;
    const body = sourceSlice(source, declarator.id?.start ?? declarator.start, end)
      .trim()
      .replace(/=$/, '')
      .trim();
    const members = objectMembers(declarator.init, comments, source, locals);
    out.push(
      exportDoc(
        name,
        kind,
        cleanSignature(prefix + body),
        doc,
        locationFor(source, owner.start ?? declaration.start),
        members,
      ),
    );
  }
  return out;
}

function objectMembers(
  node: AstNode | undefined,
  comments: ParseComment[],
  source: string,
  locals: Map<string, DocExport>,
  prefix = '',
): DocMember[] {
  if (!node || node.type !== 'ObjectExpression') return [];
  const members: DocMember[] = [];
  for (const property of node.properties ?? []) {
    if (!property || property.type === 'SpreadElement') continue;
    const name = propertyName(property.key);
    if (!name || name === '__proto__') continue;
    const memberName = prefix ? `${prefix}.${name}` : name;
    const doc = docForNode(comments, property, property, source);
    if (hasDocTag(doc, 'internal')) continue;
    const value = property.value;
    const kind = objectMemberKind(property, value);
    members.push({
      id: '',
      name: memberName,
      kind,
      signature: objectMemberSignature(property, value, source),
      signatures: [],
      aliases: [],
      doc,
      location: locationFor(source, property.start),
    });
    if (value?.type === 'ObjectExpression') {
      members.push(...objectMembers(value, comments, source, locals, memberName));
    } else if (value?.type === 'Identifier') {
      const local = locals.get(value.name);
      if (local) {
        for (const child of local.members) {
          members.push({
            ...child,
            id: '',
            name: `${memberName}.${child.name}`,
            signatures: [...(child.signatures ?? [])],
            aliases: [...(child.aliases ?? [])],
            doc: cloneDoc(child.doc),
          });
        }
      }
    }
  }
  return members;
}

function objectMemberKind(property: AstNode, value: AstNode | undefined): string {
  if (property.kind === 'get') return 'getter';
  if (property.kind === 'set') return 'setter';
  if (
    property.method ||
    value?.type === 'FunctionExpression' ||
    value?.type === 'ArrowFunctionExpression'
  )
    return 'method';
  return 'property';
}

function objectMemberSignature(
  property: AstNode,
  value: AstNode | undefined,
  source: string,
): string {
  if (property.method || property.kind === 'get' || property.kind === 'set') {
    const end = value?.body?.start ?? property.end;
    return cleanSignature(sourceSlice(source, property.start, end));
  }
  const keyStart = property.key?.start ?? property.start;
  const end = property.key?.end ?? value?.start ?? property.end;
  return cleanSignature(sourceSlice(source, keyStart, end).replace(/:$/, ''));
}

function exportDoc(
  name: string,
  kind: string,
  signature: string,
  doc: DocBlock,
  location: Location,
  members: DocMember[] = [],
  overload = false,
): DocExport {
  return {
    id: '',
    name,
    kind,
    signature,
    signatures: signature ? [signature] : [],
    aliases: [],
    doc,
    members,
    location,
    overload,
  } as DocExport & { overload: boolean };
}

export function cloneExport(item: DocExport): DocExport {
  return {
    ...item,
    signatures: [...(item.signatures ?? [])],
    aliases: [...(item.aliases ?? [])],
    ...(item.reExport ? { reExport: { ...item.reExport } } : {}),
    doc: cloneDoc(item.doc),
    members: item.members.map((member) => ({
      ...member,
      signatures: [...(member.signatures ?? [])],
      aliases: [...(member.aliases ?? [])],
      ...(member.reExport ? { reExport: { ...member.reExport } } : {}),
      doc: cloneDoc(member.doc),
    })),
  };
}

export function cloneDoc(doc: DocBlock): DocBlock {
  return DocBlockModel.from(doc).clone();
}

function functionSignature(owner: AstNode, declaration: AstNode, source: string): string {
  const end = declaration.body?.start ?? declaration.end ?? owner.end;
  return cleanSignature(sourceSlice(source, owner.start ?? declaration.start, end));
}

function classSignature(owner: AstNode, declaration: AstNode, source: string): string {
  return headerSignature(owner.start ?? declaration.start, declaration.end ?? owner.end, source);
}

function interfaceSignature(owner: AstNode, declaration: AstNode, source: string): string {
  return headerSignature(owner.start ?? declaration.start, declaration.end ?? owner.end, source);
}

function interfaceMembers(
  declaration: AstNode,
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): DocMember[] {
  const members: DocMember[] = [];
  for (const item of declaration.body?.body ?? []) {
    const doc = docForNode(comments, item, item, source);
    if (!includePrivate && hasDocTag(doc, 'internal')) continue;
    const name = propertyName(item.key);
    if (!name) continue;
    members.push({
      id: '',
      name,
      kind:
        item.type === 'TSMethodSignature'
          ? 'method'
          : item.readonly
            ? 'readonly-property'
            : 'property',
      signature: interfaceMemberSignature(item, source),
      signatures: [],
      aliases: [],
      doc,
      location: locationFor(source, item.start),
    });
  }
  return members;
}

function classMembers(
  declaration: AstNode,
  comments: ParseComment[],
  source: string,
  includePrivate: boolean,
): DocMember[] {
  const members: DocMember[] = [];
  for (const item of declaration.body?.body ?? []) {
    const doc = docForNode(comments, item, item, source);
    if (!includePrivate && (isPrivateMember(item) || hasDocTag(doc, 'internal'))) continue;
    const name = propertyName(item.key);
    if (!name) continue;
    const kind = classMemberKind(item);
    members.push({
      id: '',
      name,
      kind,
      signature: classMemberSignature(item, source),
      signatures: [],
      aliases: [],
      doc,
      location: locationFor(source, item.start),
    });
  }
  return members;
}

function classMemberKind(item: AstNode): string {
  if (item.type === 'PropertyDefinition' || item.type === 'AccessorProperty') {
    if (item.static && item.readonly) return 'static-readonly-property';
    if (item.static) return 'static-property';
    if (item.readonly) return 'readonly-property';
    return 'property';
  }
  if (item.kind === 'constructor') return 'constructor';
  if (item.kind === 'get') return 'getter';
  if (item.kind === 'set') return 'setter';
  if (item.static) return 'static-method';
  return 'method';
}

function classMemberSignature(item: AstNode, source: string): string {
  if (item.type === 'PropertyDefinition' || item.type === 'AccessorProperty') {
    const end = item.typeAnnotation?.end ?? item.value?.start ?? item.end;
    return cleanSignature(sourceSlice(source, item.start, end).trim().replace(/=$/, '').trim());
  }
  const end = item.value?.body?.start ?? item.end;
  return cleanSignature(sourceSlice(source, item.start, end));
}

function interfaceMemberSignature(item: AstNode, source: string): string {
  const prefix = item.readonly ? 'readonly ' : '';
  const start = item.key?.start ?? item.start;
  return cleanSignature(prefix + sourceSlice(source, start, item.end));
}

function headerSignature(start: number, endLimit: number, source: string): string {
  const startIndex = stringIndexForByteOffset(source, start);
  const endLimitIndex = stringIndexForByteOffset(source, endLimit);
  const open = source.indexOf('{', startIndex);
  const end = open >= 0 && open < endLimitIndex ? open + 1 : endLimitIndex;
  return cleanSignature(source.slice(startIndex, end));
}

function statementSignature(owner: AstNode, declaration: AstNode, source: string): string {
  const start = owner.start ?? declaration.start;
  const startIndex = stringIndexForByteOffset(source, start);
  const end = findStatementEnd(source, startIndex);
  const fallbackEnd = stringIndexForByteOffset(source, declaration.end ?? owner.end);
  return cleanSignature(source.slice(startIndex, end >= 0 ? end : fallbackEnd));
}

function enumSignature(owner: AstNode, declaration: AstNode, source: string): string {
  const start = owner.start ?? declaration.start;
  const end = declaration.end ?? owner.end;
  return cleanSignature(sourceSlice(source, start, end));
}

function findStatementEnd(source: string, startIndex: number): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let index = startIndex; index < source.length; index++) {
    const ch = source[index]!;
    const next = source[index + 1] ?? '';
    if (ch === '"' || ch === "'" || ch === '`') {
      index = skipQuoted(source, index, ch);
      continue;
    }
    if (ch === '/' && next === '/') {
      const lineEnd = source.indexOf('\n', index + 2);
      index = lineEnd >= 0 ? lineEnd : source.length;
      continue;
    }
    if (ch === '/' && next === '*') {
      const blockEnd = source.indexOf('*/', index + 2);
      index = blockEnd >= 0 ? blockEnd + 1 : source.length;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) return index + 1;
  }
  return -1;
}

function skipQuoted(source: string, start: number, quote: string): number {
  for (let index = start + 1; index < source.length; index++) {
    const ch = source[index]!;
    if (ch === '\\') {
      index++;
      continue;
    }
    if (ch === quote) return index;
  }
  return source.length;
}

function isPrivateMember(item: AstNode): boolean {
  return item.accessibility === 'private' || item.key?.type === 'PrivateIdentifier';
}

function propertyName(key: AstNode | undefined): string {
  if (!key) return '';
  if (key.type === 'PrivateIdentifier') return `#${key.name}`;
  if (typeof key.name === 'string') return key.name;
  if (typeof key.value === 'string') return key.value;
  return '';
}

function bindingName(pattern: AstNode | undefined): string | undefined {
  return pattern?.type === 'Identifier' ? pattern.name : undefined;
}

// ---------------------------------------------------------------------------
// JSDoc / Markdown comment parser
// ---------------------------------------------------------------------------

function docForNode(
  comments: ParseComment[],
  owner: AstNode,
  declaration: AstNode,
  source: string,
): DocBlock {
  return (
    docForSpan(comments, owner.start, source) ??
    docForSpan(comments, declaration.start, source) ??
    emptyDoc()
  );
}

function firstJsdocBefore(
  comments: ParseComment[],
  end: number,
  source: string,
): DocBlock | undefined {
  const comment = comments.find((item) => item.jsdoc && item.leading && item.start < end);
  return comment ? parseDocComment(comment, source) : undefined;
}

function docForSpan(
  comments: ParseComment[],
  start: number | undefined,
  source: string,
): DocBlock | undefined {
  if (start === undefined) return undefined;
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index]!;
    if (comment.jsdoc && comment.leading && comment.attachedTo === start)
      return parseDocComment(comment, source);
  }
  return undefined;
}

export function parseDocComment(comment: ParseComment, _source = ''): DocBlock {
  return DocBlockModel.parseComment(comment).toJSON();
}

function scannerLines(text: string): string[] {
  const scanner = new Scanner(text, {
    encoding: 'utf-8',
    format: 'doc',
  });
  const lines: string[] = [];
  while (!scanner.done) {
    const start = scanner.mark();
    scanner.eatUntil((code) => code === 10 || code === 13);
    lines.push(scanner.text(start));
    if (scanner.match('\r\n')) continue;
    if (scanner.eatChar('\n') || scanner.eatChar('\r')) continue;
  }
  return lines;
}

function docCommentLines(text: string): string[] {
  return scannerLines(text).map((rawLine) => {
    const scanner = new Scanner(rawLine, {
      encoding: 'utf-8',
      format: 'doc',
    });
    scanner.skipWhitespace();
    if (scanner.eatChar('*')) {
      if (scanner.peekCode() === 32) scanner.eat();
    }
    const start = scanner.mark();
    scanner.eatWhile(() => true);
    return scanner.text(start);
  });
}

function parseDocTag(line: string): DocTag | undefined {
  const scanner = new Scanner(line, {
    encoding: 'utf-8',
    format: 'doc',
  });
  if (!scanner.eatChar('@')) return undefined;
  const name = scanner.eatWhile((code) => code !== 32 && code !== 9 && code !== 10 && code !== 13);
  scanner.skipWhitespace();
  const valueStart = scanner.mark();
  scanner.eatWhile(() => true);
  return name
    ? {
        name,
        value: scanner.text(valueStart),
      }
    : undefined;
}

function stripInlineDirective(line: string): string {
  const scanner = new Scanner(line, {
    encoding: 'utf-8',
    format: 'doc',
  });
  let outEnd = scanner.mark();
  while (!scanner.done) {
    if ((scanner.peekCode() === 32 || scanner.peekCode() === 9) && scanner.peek(2).endsWith('@')) {
      const beforeDirective = scanner.mark();
      scanner.eat();
      if (scanner.eatChar('@')) {
        const name = scanner.eatWhile((code) => code >= 97 && code <= 122);
        if (
          name === 'param' ||
          name === 'return' ||
          name === 'returns' ||
          name === 'throws' ||
          name === 'example' ||
          name === 'see' ||
          name === 'deprecated'
        ) {
          return scanner
            .text(
              {
                offset: 0,
                line: 1,
                column: 1,
              },
              beforeDirective,
            )
            .trimEnd();
        }
      }
      scanner.restore(beforeDirective);
    }
    scanner.eat();
    outEnd = scanner.mark();
  }
  return scanner
    .text(
      {
        offset: 0,
        line: 1,
        column: 1,
      },
      outEnd,
    )
    .trimEnd();
}

export function emptyDoc(): DocBlock {
  return DocBlockModel.empty().toJSON();
}

function blocksForFreeText(lines: string[]): DocBlockItem[] {
  const blocks: DocBlockItem[] = [];
  let paragraph: string[] = [];
  let index = 0;
  const pushParagraph = () => {
    const text = trimJoinLines(paragraph);
    if (text)
      blocks.push({
        kind: 'paragraph',
        text,
      });
    paragraph = [];
  };
  while (index < lines.length) {
    const line = lines[index]!;
    const fence = line.trimStart().startsWith('```') ? line.trimStart().slice(3) : null;
    if (fence !== null) {
      pushParagraph();
      const { lang, meta } = parseFenceInfo(fence);
      index++;
      const codeLines: string[] = [];
      while (index < lines.length && !lines[index]!.trimStart().startsWith('```')) {
        codeLines.push(lines[index]!);
        index++;
      }
      if (index < lines.length) index++;
      blocks.push(codeBlock(lang, meta, codeLines));
      continue;
    }
    if (line.trim() === '') pushParagraph();
    else paragraph.push(line);
    index++;
  }
  pushParagraph();
  return blocks;
}

function parseFenceInfo(fence: string): { lang: string; meta: string } {
  const scanner = new Scanner(fence, {
    encoding: 'utf-8',
    format: 'doc',
  });
  scanner.skipWhitespace();
  const lang = scanner.eatWhile((code) => code !== 32 && code !== 9 && code !== 10 && code !== 13);
  scanner.skipWhitespace();
  const metaStart = scanner.mark();
  scanner.eatWhile(() => true);
  return {
    lang,
    meta: scanner.text(metaStart).trim(),
  };
}

function codeBlock(lang: string, meta: string, rawLines: string[]): DocBlockItem {
  const lines = dedentLines(rawLines);
  const visible: string[] = [];
  const runnable: string[] = [];
  for (const line of lines) {
    if (line.startsWith('# ')) runnable.push(line.slice(2));
    else {
      visible.push(line);
      runnable.push(line);
    }
  }
  return {
    kind: 'code',
    lang,
    meta,
    code: trimJoinLines(visible),
    hiddenCode: trimJoinLines(runnable),
  };
}

function dedentLines(lines: string[]): string[] {
  const indents = lines
    .filter((line) => line.trim() !== '')
    .map((line) => {
      let width = 0;
      for (const ch of line) {
        if (ch === ' ') width++;
        else if (ch === '\t') width += 2;
        else break;
      }
      return width;
    });
  const indent = indents.length === 0 ? 0 : Math.min(...indents);
  return indent > 0 ? lines.map((line) => removeIndent(line, indent)) : lines;
}

function removeIndent(line: string, indent: number): string {
  let remaining = indent;
  let index = 0;
  while (index < line.length && remaining > 0) {
    const ch = line[index]!;
    const width = ch === '\t' ? 2 : ch === ' ' ? 1 : 0;
    if (width === 0 || width > remaining) break;
    remaining -= width;
    index++;
  }
  return line.slice(index);
}

function trimJoinLines(lines: string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === '') start++;
  while (end > start && lines[end - 1]!.trim() === '') end--;
  return lines.slice(start, end).join('\n');
}

// ---------------------------------------------------------------------------
// Overloads, IDs, and tags
// ---------------------------------------------------------------------------

export function groupOverloads(exports: DocExport[]): void {
  const grouped: Array<DocExport & { overload?: boolean }> = [];
  for (const item of exports as Array<DocExport & { overload?: boolean }>) {
    if (item.kind === 'function') {
      const existing = grouped.find(
        (candidate) => candidate.kind === 'function' && candidate.name === item.name,
      );
      if (existing) {
        if (item.overload) existing.signatures!.push(item.signature);
        else if ((existing.signatures?.length ?? 0) === 0) {
          existing.signature = item.signature;
          existing.signatures = [item.signature];
          if (!existing.doc.text && existing.doc.tags.length === 0) existing.doc = item.doc;
        } else if (!existing.doc.text && existing.doc.tags.length === 0) {
          existing.doc = item.doc;
        }
        continue;
      }
      if (item.overload) item.signatures = [item.signature];
    }
    grouped.push(item);
  }
  for (const item of grouped) delete item.overload;
  exports.splice(0, exports.length, ...grouped);
}

export function assignDocIds(moduleDoc: ModuleDoc): void {
  const exportCounts = new Map<string, number>();
  for (const item of moduleDoc.exports) {
    const exportBase = `${moduleDoc.name}.${item.name}`;
    const exportCount = exportCounts.get(exportBase) ?? 0;
    item.id =
      exportCount === 0
        ? exportBase
        : exportCount === 1
          ? `${exportBase}:${item.kind}`
          : `${exportBase}:${item.kind}-${exportCount}`;
    exportCounts.set(exportBase, exportCount + 1);
    if ((!item.signatures || item.signatures.length === 0) && item.signature)
      item.signatures = [item.signature];
    const memberCounts = new Map<string, number>();
    for (const member of item.members) {
      const base = `${item.id}.${member.name}`;
      const count = memberCounts.get(base) ?? 0;
      member.id =
        count === 0
          ? base
          : count === 1
            ? `${base}:${member.kind}`
            : `${base}:${member.kind}-${count}`;
      memberCounts.set(base, count + 1);
      if ((!member.signatures || member.signatures.length === 0) && member.signature)
        member.signatures = [member.signature];
    }
  }
}

export function hasDocTag(doc: DocBlock, name: string): boolean {
  return doc.tags.some((tag) => tag.name === name);
}

// ---------------------------------------------------------------------------
// Signature formatting and wrapping
// ---------------------------------------------------------------------------

export function sourceSlice(source: string, start: number, end: number): string {
  return source.slice(
    stringIndexForByteOffset(source, start),
    stringIndexForByteOffset(source, end),
  );
}

export function cleanSignature(value: string): string {
  const signature = compactSignature(
    stripSignatureComments(value)
      .replace(/^export\s+default\s+/, '')
      .replace(/^export\s+/, '')
      .replace(/;+\s*$/, ''),
  );
  return formatDocSignature(signature);
}

function compactSignature(value: string): string {
  return value.trim().replace(/\n/g, ' ').split(/\s+/).join(' ');
}

export function formatDocSignature(signature: string): string {
  const formatted =
    formatCompleteSignature(signature) ??
    formatOpenDeclarationSignature(signature) ??
    formatObjectMemberSignature(signature) ??
    formatClassMemberSignature(signature) ??
    signature;
  return wrapLongSignature(formatted);
}

function formatCompleteSignature(signature: string): string | undefined {
  const source = needsAmbientSignature(signature) ? `declare ${signature};` : `${signature};`;
  const code = formattedTypeScript(source, 'dts');
  if (!code) return undefined;
  const cleaned = stripDeclarePrefix(trimTrailingSemicolons(code));
  return cleaned || undefined;
}

function formatOpenDeclarationSignature(signature: string): string | undefined {
  if (!signature.endsWith('{')) return undefined;
  const code = formattedTypeScript(`${signature}\n}`, 'ts');
  if (!code?.endsWith('\n}')) return undefined;
  return code.slice(0, -2).trimEnd();
}

function formatObjectMemberSignature(signature: string): string | undefined {
  const code = formattedTypeScript(`type __DocSignature = {\n${signature};\n};`, 'dts');
  if (!code) return undefined;
  return extractFormattedBody(code, 'type __DocSignature = {', '\n};');
}

function formatClassMemberSignature(signature: string): string | undefined {
  const code = formattedTypeScript(`declare class __DocSignature {\n${signature};\n}`, 'dts');
  if (!code) return undefined;
  return extractFormattedBody(code, 'declare class __DocSignature {', '\n}');
}

function formattedTypeScript(source: string, sourceType: 'ts' | 'dts'): string | undefined {
  const result = formatTypeScript(source, { sourceType });
  if (!result.ok || !result.code) return undefined;
  return result.code.trim();
}

function needsAmbientSignature(signature: string): boolean {
  return /^(?:async\s+)?function\b/.test(signature) || /^(?:const|let|var)\s+\w/.test(signature);
}

function stripDeclarePrefix(signature: string): string {
  return signature.replace(/^declare\s+/, '');
}

function trimTrailingSemicolons(signature: string): string {
  return signature.replace(/;+\s*$/, '');
}

function extractFormattedBody(code: string, prefix: string, suffix: string): string | undefined {
  if (!code.startsWith(prefix) || !code.endsWith(suffix)) return undefined;
  const body = dedentText(code.slice(prefix.length, code.length - suffix.length)).trim();
  return body ? trimTrailingSemicolons(body) : undefined;
}

function dedentText(value: string): string {
  const lines = value.replace(/^\n/, '').replace(/\n$/, '').split('\n');
  const indents = lines
    .filter((line) => line.trim().length > 0)
    .map((line) => line.match(/^ */)?.[0].length ?? 0);
  const indent = indents.length === 0 ? 0 : Math.min(...indents);
  return indent > 0
    ? lines.map((line) => line.slice(Math.min(indent, line.length))).join('\n')
    : lines.join('\n');
}

export function wrapLongSignature(signature: string): string {
  if (signature.includes('\n') || signature.length <= SIGNATURE_WRAP_COLUMN) return signature;
  if (!/[{},();]/.test(signature)) return signature;
  const lines: string[] = [];
  let current = '';
  let indent = 0;
  let parenDepth = 0;
  let angleDepth = 0;
  const append = (text: string) => {
    current += text;
  };
  const newline = (nextIndent = indent) => {
    const line = current.trimEnd();
    if (line.length > 0) lines.push('  '.repeat(Math.max(0, nextIndent)) + line.trimStart());
    current = '';
  };
  for (let index = 0; index < signature.length; index++) {
    const ch = signature[index]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipQuoted(signature, index, ch);
      append(signature.slice(index, end + 1));
      index = end;
      continue;
    }
    if (ch === '<') {
      angleDepth++;
      append(ch);
      continue;
    }
    if (ch === '>' && angleDepth > 0) {
      angleDepth--;
      append(ch);
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      append(ch);
      newline(indent);
      indent++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (current.trim().length > 0) newline(indent);
      indent = Math.max(0, indent - 1);
      append(ch);
      continue;
    }
    if (ch === '{') {
      append(ch);
      newline(indent);
      indent++;
      continue;
    }
    if (ch === '}') {
      if (current.trim().length > 0) newline(indent);
      indent = Math.max(0, indent - 1);
      append(ch);
      continue;
    }
    if (ch === ';') {
      append(ch);
      newline(indent);
      continue;
    }
    if (ch === ',' && angleDepth === 0 && (parenDepth > 0 || indent > 0)) {
      append(ch);
      newline(indent);
      continue;
    }
    append(ch);
  }
  if (current.trim().length > 0) newline(indent);
  return lines.join('\n');
}

export function stripSignatureComments(source: string): string {
  let out = '';
  for (let index = 0; index < source.length; index++) {
    const ch = source[index]!;
    const next = source[index + 1] ?? '';
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipQuoted(source, index, ch);
      out += source.slice(index, end + 1);
      index = end;
      continue;
    }
    if (ch === '/' && next === '/') {
      const lineEnd = source.indexOf('\n', index + 2);
      index = lineEnd >= 0 ? lineEnd - 1 : source.length;
      continue;
    }
    if (ch === '/' && next === '*') {
      const blockEnd = source.indexOf('*/', index + 2);
      index = blockEnd >= 0 ? blockEnd + 1 : source.length;
      continue;
    }
    out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// UTF-8 byte offset -> UTF-16 string index mapping
// ---------------------------------------------------------------------------

export function locationFor(source: string, offset: number): Location {
  const sourceIndex = stringIndexForByteOffset(source, offset);
  let line = 1;
  let column = 1;
  for (let index = 0; index < sourceIndex; index++) {
    if (source.charCodeAt(index) === 10) {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

export function stringIndexForByteOffset(source: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  const map = byteToStringOffsetMap(source);
  if (byteOffset >= map.length) return source.length;
  const exact = map[byteOffset];
  if (exact !== undefined) return exact;
  for (let index = byteOffset - 1; index >= 0; index--) {
    if (map[index] !== undefined) return map[index]!;
  }
  return 0;
}

export function byteToStringOffsetMap(source: string): number[] {
  let map = stringOffsetCache.get(source);
  if (map) return map;
  map = [];
  let byteOffset = 0;
  for (let index = 0; index < source.length; ) {
    map[byteOffset] = index;
    const codePoint = source.codePointAt(index)!;
    index += codePoint > 65535 ? 2 : 1;
    byteOffset += utf8ByteLengthForCodePoint(codePoint);
  }
  map[byteOffset] = source.length;
  stringOffsetCache.set(source, map);
  return map;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; ) {
    const codePoint = value.codePointAt(index)!;
    index += codePoint > 65535 ? 2 : 1;
    bytes += utf8ByteLengthForCodePoint(codePoint);
  }
  return bytes;
}

function utf8ByteLengthForCodePoint(codePoint: number): number {
  if (codePoint <= 127) return 1;
  if (codePoint <= 2047) return 2;
  if (codePoint <= 65535) return 3;
  return 4;
}

// ---------------------------------------------------------------------------
// Module disambiguation and re-export graph resolution
// ---------------------------------------------------------------------------

export function stripParsedModuleFields(moduleDoc: ParsedModuleDoc): ModuleDoc {
  const {
    internal: _internal,
    reExports: _reExports,
    reExportsResolved: _resolved,
    ...publicDoc
  } = moduleDoc;
  return publicDoc;
}

export function resolveReExports(modules: ParsedModuleDoc[], includePrivate: boolean): void {
  for (const moduleDoc of modules)
    resolveModuleReExports(moduleDoc, modules, includePrivate, new Set());
}

function resolveModuleReExports(
  moduleDoc: ParsedModuleDoc,
  modules: ParsedModuleDoc[],
  includePrivate: boolean,
  stack: Set<string>,
): void {
  if (moduleDoc.reExportsResolved) return;
  const key = normalizeDocPath(moduleDoc.path);
  if (stack.has(key)) return;
  stack.add(key);
  const existingNames = new Set(moduleDoc.exports.map((item) => item.name));
  for (const spec of moduleDoc.reExports) {
    const sourceModule = resolveReExportModule(modules, moduleDoc, spec.source);
    if (!sourceModule) continue;
    resolveModuleReExports(sourceModule, modules, includePrivate, stack);
    if (spec.all) {
      for (const sourceExport of sourceModule.exports) {
        if (sourceExport.name === 'default' || existingNames.has(sourceExport.name)) continue;
        const item = materializeReExport(
          sourceExport,
          sourceExport.name,
          sourceModule,
          includePrivate,
        );
        if (!item) continue;
        moduleDoc.exports.push(item);
        existingNames.add(item.name);
      }
      continue;
    }
    if (spec.namespace) {
      if (existingNames.has(spec.exportedName)) continue;
      const item = materializeNamespaceReExport(spec.exportedName, sourceModule, includePrivate);
      if (!item) continue;
      moduleDoc.exports.push(item);
      existingNames.add(item.name);
      continue;
    }
    if (existingNames.has(spec.exportedName)) continue;
    const sourceExport = sourceModule.exports.find((item) => item.name === spec.sourceName);
    if (!sourceExport) continue;
    const item = materializeReExport(sourceExport, spec.exportedName, sourceModule, includePrivate);
    if (!item) continue;
    moduleDoc.exports.push(item);
    existingNames.add(item.name);
  }
  groupOverloads(moduleDoc.exports);
  assignDocIds(moduleDoc);
  moduleDoc.reExportsResolved = true;
  stack.delete(key);
}

function resolveReExportModule(
  modules: ParsedModuleDoc[],
  fromModule: ParsedModuleDoc,
  specifier: string,
): ParsedModuleDoc | undefined {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const currentDir = dirname(normalizeDocPath(fromModule.path)).toString();
    const target = normalizeRelativePath(
      currentDir === '.' ? specifier : `${currentDir}/${specifier}`,
    );
    const candidates = modulePathCandidates(target);
    return modules.find((moduleDoc) => candidates.has(normalizeDocPath(moduleDoc.path)));
  }
  if (specifier.startsWith('internal:')) {
    const source = specifier.slice('internal:'.length);
    const fromPath = normalizeDocPath(fromModule.path);
    const firstSegment = fromPath.includes('/') ? fromPath.slice(0, fromPath.indexOf('/')) : '';
    const candidates = modulePathCandidates(`internal/${source}`);
    if (firstSegment) {
      for (const candidate of modulePathCandidates(`${firstSegment}/internal/${source}`))
        candidates.add(candidate);
    }
    const match = modules.find((moduleDoc) => candidates.has(normalizeDocPath(moduleDoc.path)));
    if (match) return match;
  }
  return modules.find(
    (moduleDoc) =>
      moduleDoc.sourceModule === specifier ||
      moduleDoc.name === specifier ||
      normalizeDocPath(moduleDoc.path) === specifier,
  );
}

function modulePathCandidates(path: string): Set<string> {
  const out = new Set<string>([normalizeDocPath(path)]);
  if (!/\.(m?ts|m?js)$/i.test(path)) {
    for (const ext of ['.ts', '.mts', '.mjs', '.js']) out.add(normalizeDocPath(path + ext));
    for (const ext of ['.ts', '.mts', '.mjs', '.js'])
      out.add(normalizeDocPath(`${path}/index${ext}`));
  }
  return out;
}

function materializeReExport(
  sourceExport: DocExport,
  exportedName: string,
  sourceModule: ParsedModuleDoc,
  includePrivate: boolean,
): DocExport | undefined {
  if (sourceExport.reExport?.mode === 'link') {
    return linkedReExport(
      sourceExport,
      exportedName,
      sourceExport.reExport.sourceModule,
      sourceExport.reExport.sourceName,
      sourceExport.reExport.sourceId,
    );
  }
  const sourceVisible = includePrivate || !sourceModule.internal;
  if (sourceVisible) {
    return linkedReExport(
      sourceExport,
      exportedName,
      sourceModule.name,
      sourceExport.name,
      sourceExport.id,
    );
  }
  const item = cloneExport(sourceExport);
  item.name = exportedName;
  item.signature = aliasSignature(item.signature, sourceExport.name, exportedName);
  item.signatures = signaturesOf(item).map((signature) =>
    aliasSignature(signature, sourceExport.name, exportedName),
  );
  item.reExport = {
    mode: 'inline',
    sourceModule: sourceModule.name,
    sourceName: sourceExport.name,
    ...(sourceExport.id === undefined ? {} : { sourceId: sourceExport.id }),
  };
  return item;
}

function linkedReExport(
  sourceExport: DocExport,
  exportedName: string,
  sourceModule: string,
  sourceName: string,
  sourceId?: string,
): DocExport {
  const item = cloneExport(sourceExport);
  item.name = exportedName;
  item.signature = aliasSignature(item.signature, sourceExport.name, exportedName);
  item.signatures = signaturesOf(item).map((signature) =>
    aliasSignature(signature, sourceExport.name, exportedName),
  );
  item.doc = emptyDoc();
  item.members = [];
  item.reExport = {
    mode: 'link',
    sourceModule,
    sourceName,
    ...(sourceId === undefined ? {} : { sourceId }),
  };
  return item;
}

function materializeNamespaceReExport(
  exportedName: string,
  sourceModule: ParsedModuleDoc,
  includePrivate: boolean,
): DocExport {
  const sourceVisible = includePrivate || !sourceModule.internal;
  const item = exportDoc(
    exportedName,
    'namespace',
    `namespace ${exportedName}`,
    sourceVisible ? emptyDoc() : cloneDoc(sourceModule.doc),
    { line: 1, column: 1 },
  );
  item.reExport = {
    mode: sourceVisible ? 'link' : 'inline',
    sourceModule: sourceModule.name,
    sourceName: '*',
    ...(sourceModule.id === undefined ? {} : { sourceId: sourceModule.id }),
  };
  if (!sourceVisible) {
    item.members = sourceModule.exports
      .filter((sourceExport) => sourceExport.name !== 'default')
      .map((sourceExport) => exportAsMember(sourceExport));
  }
  return item;
}

function exportAsMember(item: DocExport): DocMember {
  return {
    id: '',
    name: item.name,
    kind: item.kind,
    signature: item.signature,
    signatures: signaturesOf(item),
    aliases: [...(item.aliases ?? [])],
    ...(item.reExport ? { reExport: { ...item.reExport } } : {}),
    doc: cloneDoc(item.doc),
    location: item.location,
  };
}

function aliasSignature(signature: string, sourceName: string, exportedName: string): string {
  if (!signature || sourceName === exportedName || sourceName === '*') return signature;
  const escaped = sourceName.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  return signature.replace(new RegExp(`\\b${escaped}\\b`), exportedName);
}

export function disambiguateModules(modules: ModuleDoc[]): void {
  const counts = new Map<string, number>();
  for (const moduleDoc of modules)
    counts.set(moduleDoc.name, (counts.get(moduleDoc.name) ?? 0) + 1);
  for (const moduleDoc of modules) {
    const model = ModuleDocModel.from(moduleDoc);
    if (model.isAmbient) continue;
    if ((counts.get(moduleDoc.name) ?? 0) <= 1 && moduleDoc.name !== 'index') continue;
    const oldName = moduleDoc.name;
    const newName = moduleNameFromPath(moduleDoc.path);
    if (newName === oldName) continue;
    moduleDoc.name = newName;
    moduleDoc.id = `module:${newName}`;
    moduleDoc.sourceModule = newName;
    model.rewriteSymbolIds(oldName, newName);
  }
}

function moduleNameFromPath(path: string): string {
  let rel = path;
  const base = cwd().replace(/\/$/, '') + '/';
  if (rel.startsWith(base)) rel = rel.slice(base.length);
  rel = stripSourceExtension(rel);
  return rel.replace(/^\.\//, '').replace(/\/index$/i, '');
}

export function rewriteSymbolIds(moduleDoc: ModuleDoc, oldName: string, newName: string): void {
  const oldPrefix = `${oldName}.`;
  const newPrefix = `${newName}.`;
  for (const item of moduleDoc.exports) {
    if (item.id?.startsWith(oldPrefix)) item.id = newPrefix + item.id.slice(oldPrefix.length);
    for (const member of item.members) {
      if (member.id?.startsWith(oldPrefix))
        member.id = newPrefix + member.id.slice(oldPrefix.length);
    }
  }
}

export async function extractApi(files: string[], includePrivate = false): Promise<ApiDoc> {
  const modules: ParsedModuleDoc[] = [];
  for (const file of files) {
    modules.push(...(await extractModulesFromSource(String(file), includePrivate)));
  }
  disambiguateModules(modules);
  resolveReExports(modules, includePrivate);
  const visibleModules = includePrivate
    ? modules
    : modules.filter((moduleDoc) => !moduleDoc.internal);
  return {
    schemaVersion: 4,
    modules: visibleModules.map(stripParsedModuleFields),
  };
}
