/**
 * internal:docs/render — Markdown/HTML documentation renderers, guide frontmatter,
 * sidebar tree construction, and collocated `FlatSymbol` / `SidebarNode` / `ApiDocModel`.
 *
 * Transforms extracted `ApiDoc` records and Markdown guides into static Markdown
 * files, themed HTML pages (via `fino:ui/realm`), navigation trees, and `show`
 * CLI output.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { basename, dirname, resolve } from '../../file/path.ts';
import { cwd } from '../../process.ts';
import {
  parse as parseMarkdown,
  renderHtml,
  renderInlineHtml,
  type MarkdownNode,
  type MarkdownOptions,
} from '../../format/markdown.ts';
import { parse as parseYaml } from '../../format/yaml.ts';
import { escapeHtml } from '../../template.ts';
import { Scanner } from '../../parsing/scanner.ts';
import { h, renderStatic, type VNode } from 'fino:ui';
import { htmlSink, renderToHtml } from 'fino:ui/html';
import { renderRealmAll } from 'fino:ui/realm';
import type { PortableValue } from 'fino:ui/portable';
import { GuideBody, ModuleBody, relativeHref, type DocsNavNode } from '../../commands/doc/theme.ts';
import {
  API_JSON_NAME,
  DOCS_DB_NAME,
  DOCS_DIR_NAME,
  DocBlockModel,
  compareAscii,
  docsDir,
  moduleHref,
  normalizeDocPath,
  normalizeRelativePath,
  pathExists,
  projectRelativePath,
  readTextFile,
  signaturesOf,
  writeTextFile,
  type ApiDoc,
  type DocBlock,
  type DocExport,
  type DocMember,
  type GuideDoc,
  type Location,
  type ModuleDoc,
} from './extract.ts';
import {
  MDN_SIGNATURE_TYPES,
  renderHighlightedTypeScript,
  shouldHighlightLanguage,
} from './highlight.ts';

const fs = new DiskFileSystem();

export const DOCS_CSS_NAME = 'docs.css';
export const DOCS_JS_NAME = 'docs.js';
export const DEFAULT_DOCS_THEME = 'fino:commands/doc/theme';

export const DOCS_CSS = `:root{color-scheme:light dark;--border:#d0d7de;--muted:#57606a;--text:#1f2328;--link:#0969da;--bg:#ffffff;--sidebar:#f6f8fa;--code-bg:#f6f8fa;--table-header:#f6f8fa;--table-row:#ffffff;--table-row-alt:#fbfcfd;--tok-keyword:#cf222e;--tok-string:#0a3069;--tok-number:#0550ae;--tok-comment:#6e7781;--tok-regexp:#8250df;--tok-type:#953800}@media(prefers-color-scheme:dark){:root{--border:#30363d;--muted:#8b949e;--text:#e6edf3;--link:#58a6ff;--bg:#0d1117;--sidebar:#161b22;--code-bg:#161b22;--table-header:#161b22;--table-row:#0d1117;--table-row-alt:#111820;--tok-keyword:#ff7b72;--tok-string:#a5d6ff;--tok-number:#79c0ff;--tok-comment:#8b949e;--tok-regexp:#d2a8ff;--tok-type:#ffa657}}*{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;line-height:1.5;color:var(--text);background:var(--bg);overflow:hidden}a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}.docs-layout{display:grid;grid-template-columns:280px minmax(0,1fr);height:100vh}.docs-layout-api{grid-template-columns:280px minmax(0,1fr) 240px}.docs-sidebar{grid-column:1;grid-row:1;background:var(--sidebar);border-right:1px solid var(--border);padding:24px 18px;overflow:auto}.docs-sidebar-title{font-weight:700;margin:0 0 12px}.docs-sidebar ul{list-style:none;margin:0;padding-left:14px}.docs-sidebar>ul{padding-left:0}.docs-sidebar li{margin:4px 0}.docs-sidebar-directory{font-size:.85rem;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin-top:12px}.docs-sidebar-link{display:inline-flex;align-items:center;gap:6px;padding:2px 0}.docs-sidebar-icon{width:14px;height:14px;flex:0 0 14px;color:var(--muted);opacity:.62}.docs-sidebar a[aria-current="page"]{font-weight:700;color:var(--text)}main{display:block;max-width:980px;width:100%;height:100vh;overflow:auto;padding:40px 48px 72px;grid-column:2;grid-row:1}.docs-page-index{border-left:1px solid var(--border);padding:40px 18px 72px;overflow:auto;position:sticky;top:0;height:100vh;grid-column:3;grid-row:1}.docs-page-index-title{font-size:.85rem;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin:0 0 10px}.docs-page-index ul{list-style:none;margin:0;padding-left:14px}.docs-page-index>ul{padding-left:0}.docs-page-index li{margin:4px 0}.docs-page-index a{display:inline-block;padding:2px 0}.docs-page-index-members{font-size:.92rem}h2{margin:44px 0 20px}p{margin:0 0 12px}pre{background:var(--code-bg);border:1px solid var(--border);border-radius:6px;padding:12px;margin:10px 0 18px;overflow:auto}table{width:100%;border-collapse:separate;border-spacing:0;margin:16px 0 24px;border:1px solid var(--border);border-radius:7px;overflow:hidden;font-size:.95rem;background:var(--table-row)}th,td{padding:10px 14px;border-bottom:1px solid var(--border);vertical-align:top;text-align:left}th{background:var(--table-header);font-size:.82rem;font-weight:700;color:var(--muted);text-transform:uppercase}tbody tr:nth-child(even) td{background:var(--table-row-alt)}tbody tr:last-child td{border-bottom:0}td+td,th+th{border-left:1px solid var(--border)}td code,th code{white-space:nowrap}code{font-family:ui-monospace,Menlo,monospace;white-space:pre-wrap}.tok-keyword{color:var(--tok-keyword)}.tok-string{color:var(--tok-string)}.tok-number{color:var(--tok-number)}.tok-comment{color:var(--tok-comment)}.tok-regexp{color:var(--tok-regexp)}.tok-type{color:var(--tok-type)}.tag{color:var(--muted)}.muted{color:var(--muted)}main>p.muted{margin:0 0 16px}.docs-symbol{margin:0 0 72px}.docs-symbol>h3{margin:0 0 8px}.docs-symbol>h3+p,.member>h5+p{margin-top:0}.docs-symbol>h3+pre,.member>h5+pre{margin-top:0}.docs-symbol>:last-child,.member>:last-child{margin-bottom:0}.docs-symbol>h4{margin:34px 0 14px}.member{border-left:3px solid var(--border);padding-left:14px;margin:22px 0 42px}.member>h5{margin:0 0 8px}@media(max-width:760px){body{overflow:auto}.docs-layout,.docs-layout-api{display:block;height:auto}.docs-sidebar{border-right:0;border-bottom:1px solid var(--border);max-height:45vh}.docs-sidebar,.docs-page-index,main{height:auto}.docs-page-index{border-left:0;border-bottom:1px solid var(--border);padding:18px 20px;position:static;max-height:none}main{padding:28px 20px 48px;overflow:visible}table{display:block;overflow-x:auto}th,td{padding:9px 12px}.docs-symbol{margin-bottom:56px}.member{margin:18px 0 34px}}`;
export const DOCS_HTML_CSS = `${DOCS_CSS}.docs-page-index-heading-3{padding-left:10px}.docs-page-index-heading-4{padding-left:20px}.docs-page-index-heading-5{padding-left:30px}.docs-page-index-heading-6{padding-left:40px}.docs-loading{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:.95rem}.docs-loading-spinner{width:14px;height:14px;border:2px solid var(--border);border-top-color:var(--muted);border-radius:50%;animation:docs-spin .8s linear infinite}@keyframes docs-spin{to{transform:rotate(360deg)}}@media(prefers-color-scheme:dark){main img[src$=".svg"]{filter:invert(1) brightness(1.25)}}`;
export const DOCS_CLIENT_JS = `
(() => {
  if (!('DOMParser' in window) || !('fetch' in window) || !('history' in window)) return;
  const parser = new DOMParser();
  const isHtmlPage = (url) => {
    const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    return url.pathname.endsWith('/') || !name.includes('.') || name.endsWith('.html');
  };
  const linkTarget = (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
    const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self')) return null;
    const raw = anchor.getAttribute('href');
    if (!raw || raw.startsWith('#')) return null;
    const url = new URL(raw, location.href);
    if (url.origin !== location.origin || !['http:', 'https:', 'file:'].includes(url.protocol) || !isHtmlPage(url)) return null;
    if (url.pathname === location.pathname && url.search === location.search) return null;
    return url;
  };
  const scrollMain = (url) => requestAnimationFrame(() => {
    const main = document.querySelector('main');
    if (!main) return;
    if (url.hash) {
      try {
        document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
      } catch {
        main.scrollTo(0, 0);
      }
    } else main.scrollTo(0, 0);
  });
  const loadingHtml = '<div class="docs-loading" role="status" aria-live="polite"><span class="docs-loading-spinner" aria-hidden="true"></span><span>Loading</span></div>';
  const showLoading = () => {
    const layout = document.querySelector('.docs-layout');
    const main = document.querySelector('main');
    if (!layout || !main) return;
    main.innerHTML = loadingHtml;
    main.scrollTo(0, 0);
    let pageIndex = document.querySelector('.docs-page-index');
    if (!pageIndex) {
      layout.classList.add('docs-layout-api');
      pageIndex = document.createElement('nav');
      pageIndex.className = 'docs-page-index docs-page-index-loading';
      pageIndex.setAttribute('aria-label', 'Page loading');
      layout.insertBefore(pageIndex, main);
    }
    pageIndex.innerHTML = loadingHtml;
  };
  const navigate = async (url, push) => {
    showLoading();
    const response = await fetch(url.href, { headers: { Accept: 'text/html' } });
    if (!response.ok) throw new Error('navigation request failed');
    const doc = parser.parseFromString(await response.text(), 'text/html');
    const nextLayout = doc.querySelector('.docs-layout');
    const nextSidebar = doc.querySelector('.docs-sidebar');
    const nextMain = doc.querySelector('main');
    const layout = document.querySelector('.docs-layout');
    const sidebar = document.querySelector('.docs-sidebar');
    const main = document.querySelector('main');
    if (!nextLayout || !nextSidebar || !nextMain || !layout || !sidebar || !main) throw new Error('navigation target is not a docs page');
    const sidebarScroll = sidebar.scrollTop;
    if (push) history.pushState({ docsNavigation: true }, '', url.href);
    document.title = doc.title;
    layout.className = nextLayout.className;
    sidebar.replaceWith(nextSidebar);
    nextSidebar.scrollTop = sidebarScroll;
    const pageIndex = document.querySelector('.docs-page-index');
    const nextPageIndex = doc.querySelector('.docs-page-index');
    if (pageIndex && nextPageIndex) pageIndex.replaceWith(nextPageIndex);
    else if (pageIndex) pageIndex.remove();
    else if (nextPageIndex) layout.insertBefore(nextPageIndex, main);
    main.replaceWith(nextMain);
    scrollMain(url);
  };
  history.replaceState({ docsNavigation: true }, '', location.href);
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  document.addEventListener('click', async (event) => {
    const url = linkTarget(event);
    if (!url) return;
    event.preventDefault();
    try {
      await navigate(url, true);
    } catch {
      location.href = url.href;
    }
  });
  addEventListener('popstate', () => {
    navigate(new URL(location.href), false).catch(() => location.reload());
  });
})();
`;

export interface HtmlRenderContext {
  model: ApiDocModel;
  api: ApiDoc;
  module: ModuleDoc;
  currentHref: string;
}

export interface HighlightContext extends HtmlRenderContext {
  linkIdentifiers?: boolean;
}

export interface SourceAssetRef {
  sourcePath: string;
  outputPath: string;
}

export interface SourceLinkResolverOptions {
  assets?: Map<string, SourceAssetRef>;
}

export interface HtmlMember {
  id: string;
  name: string;
  kind: string;
  titleHtml: string;
  overloadsHtml: string;
  docHtml: string;
}

export interface HtmlExport extends HtmlMember {
  memberGroups: HtmlGroup<HtmlMember>[];
  hasMemberGroups: boolean;
}

export interface HtmlGroup<T> {
  title: string;
  items: T[];
}

export interface HtmlModule {
  name: string;
  id: string;
  title: string;
  path: string;
  href: string;
  exportCount: number;
  summary: string;
  summaryHtml: string;
  docHtml: string;
  symbolIndexHtml: string;
  hasSymbolIndex: boolean;
  groups: HtmlGroup<HtmlExport>[];
  hasGroups: boolean;
}

export interface HtmlGuide {
  id: string;
  title: string;
  path: string;
  href: string;
  html: string;
  pageIndexHtml: string;
  hasPageIndex: boolean;
}

export interface SidebarEntry {
  label: string;
  href: string;
  kind: 'api' | 'guide';
  weight?: number;
}

export interface ParsedGuideMarkdown {
  text: string;
  weight?: number;
  virtualPath?: string;
}

export interface GuideHeading {
  id: string;
  level: number;
  titleHtml: string;
}

export function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:-]+/g, '-');
}

// ---------------------------------------------------------------------------
// Collocated FlatSymbol, SidebarNode, and ApiDocModel
// ---------------------------------------------------------------------------

/** Flattened symbol (top-level export or nested member) with search & render helpers. */
export class FlatSymbol {
  readonly module: ModuleDoc;
  readonly export: DocExport;
  readonly member: DocMember | undefined;
  readonly id: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly kind: string;
  readonly signature: string;
  readonly signatures: string[];
  readonly doc: DocBlock;
  readonly location: Location;

  constructor(init: {
    module: ModuleDoc;
    export: DocExport;
    member?: DocMember;
    id: string;
    name: string;
    qualifiedName: string;
    kind: string;
    signature: string;
    signatures: string[];
    doc: DocBlock;
    location: Location;
  }) {
    this.module = init.module;
    this.export = init.export;
    this.member = init.member;
    this.id = init.id;
    this.name = init.name;
    this.qualifiedName = init.qualifiedName;
    this.kind = init.kind;
    this.signature = init.signature;
    this.signatures = init.signatures;
    this.doc = init.doc;
    this.location = init.location;
  }

  anchor(): string {
    return slug(this.id);
  }

  href(fromHref = 'index.html'): string {
    return `${relativeHref(fromHref, moduleHref(this.module))}#${this.anchor()}`;
  }

  searchableText(): string {
    const blocks = this.doc.blocks ?? [];
    return [
      this.id,
      this.name,
      this.qualifiedName,
      this.kind,
      this.signatures.join('\n'),
      this.member?.reExport
        ? `${this.member.reExport.sourceModule} ${this.member.reExport.sourceName} ${this.member.reExport.sourceId ?? ''}`
        : '',
      this.export.reExport
        ? `${this.export.reExport.sourceModule} ${this.export.reExport.sourceName} ${this.export.reExport.sourceId ?? ''}`
        : '',
      this.doc.text,
      ...this.doc.tags.map((tag) => `${tag.name} ${tag.value}`),
      ...blocks.map((block) =>
        [block.kind, block.text, block.name, block.description, block.code]
          .filter(Boolean)
          .join(' '),
      ),
    ].join('\n');
  }

  score(query: string): number {
    const q = query.toLowerCase();
    const id = this.id.toLowerCase();
    const name = this.name.toLowerCase();
    const qualified = this.qualifiedName.toLowerCase();
    const text = this.searchableText().toLowerCase();
    let score = 0;
    if (id === q || qualified === q) score += 1e3;
    if (name === q) score += 700;
    if (id.endsWith('.' + q) || qualified.endsWith('.' + q)) score += 400;
    if (id.includes(q) || qualified.includes(q)) score += 200;
    if (text.includes(q)) score += 100;
    for (const token of q.split(/\s+/).filter(Boolean)) {
      if (text.includes(token)) score += 20;
    }
    return score;
  }

  renderMarkdown(): string {
    return this.member ? renderMember(this.member) : renderExport(this.export);
  }
}

/** Hierarchical navigation node used to build sorted, collapsed site sidebars. */
export class SidebarNode {
  name: string;
  path: string;
  entry: SidebarEntry | undefined;
  children: Map<string, SidebarNode>;

  constructor(
    name: string,
    path: string,
    entry?: SidebarEntry,
    children: Map<string, SidebarNode> = new Map(),
  ) {
    this.name = name;
    this.path = path;
    this.entry = entry;
    this.children = children;
  }

  toNavNode(): DocsNavNode {
    const children = [...this.children.values()].map((child) => child.toNavNode());
    if (this.entry === undefined) return { label: this.name, children };
    return {
      label: this.entry.label,
      href: this.entry.href,
      kind: this.entry.kind,
      children,
    };
  }

  promoteIndexGuides(): void {
    for (const node of this.children.values()) node.promoteIndexGuides();
    const index = this.children.get('index');
    // A guide disambiguated to <dir>/index.html is the directory's landing
    // page, so the directory header should link to it instead of nesting it.
    if (!this.entry && index?.entry?.kind === 'guide' && index.children.size === 0) {
      this.entry = index.entry;
      this.children.delete('index');
    }
  }

  collapse(): SidebarNode {
    this.children = new Map(
      [...this.children.values()].map((child) => {
        const collapsed = child.collapse();
        return [collapsed.name, collapsed] as const;
      }),
    );
    let current: SidebarNode = this;
    while (!current.entry && current.children.size === 1) {
      const child = [...current.children.values()][0]!;
      if (child.entry) break;
      current = new SidebarNode(
        `${current.name}/${child.name}`,
        child.path,
        undefined,
        child.children,
      );
    }
    return current;
  }

  sort(): SidebarNode {
    const sorted = [...this.children.values()]
      .sort(SidebarNode.compare)
      .map((child) => child.sort());
    this.children = new Map(sorted.map((child) => [child.name, child]));
    return this;
  }

  static compare(a: SidebarNode, b: SidebarNode): number {
    const rank = (node: SidebarNode) => (node.entry?.kind === 'guide' ? 0 : 1);
    return (
      rank(a) - rank(b) || SidebarNode.#compareGuideWeight(a, b) || compareAscii(a.name, b.name)
    );
  }

  static #compareGuideWeight(a: SidebarNode, b: SidebarNode): number {
    if (a.entry?.kind !== 'guide' || b.entry?.kind !== 'guide') return 0;
    const left = a.entry.weight;
    const right = b.entry.weight;
    if (left === undefined && right === undefined) return 0;
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return left - right;
  }

  static sharedBase(entries: SidebarEntry[]): string | undefined {
    let first: string | undefined;
    let hasNested = false;
    for (const entry of entries) {
      const parts = entry.href
        .replace(/\.html$/i, '')
        .split('/')
        .filter(Boolean);
      if (parts.length === 0) return undefined;
      first ??= parts[0];
      if (parts[0] !== first) return undefined;
      if (parts.length > 1) hasNested = true;
    }
    return hasNested ? first : undefined;
  }

  static buildTree(entries: SidebarEntry[], rootName?: string): SidebarNode[] {
    if (entries.length === 0) return [];
    const root = new Map<string, SidebarNode>();
    const base = SidebarNode.sharedBase(entries);
    const ensureNode = (
      siblings: Map<string, SidebarNode>,
      name: string,
      path: string,
    ): SidebarNode => {
      let node = siblings.get(name);
      if (!node) {
        node = new SidebarNode(name, path);
        siblings.set(name, node);
      }
      return node;
    };
    for (const entry of entries) {
      const hrefParts = entry.href
        .replace(/\.html$/i, '')
        .split('/')
        .filter(Boolean);
      const parts = base === undefined ? hrefParts : hrefParts.slice(1);
      let siblings = root;
      let currentPath = '';
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index]!;
        currentPath = currentPath ? `${currentPath}/${part}` : part;
        const node = ensureNode(siblings, part, currentPath);
        if (index === parts.length - 1) node.entry = entry;
        siblings = node.children;
      }
    }
    for (const node of root.values()) node.promoteIndexGuides();
    const sorted = [...root.values()]
      .sort(SidebarNode.compare)
      .map((node) => node.sort().collapse());
    if (rootName === undefined) return sorted;
    return [
      new SidebarNode(
        rootName,
        rootName,
        undefined,
        new Map(sorted.map((node) => [node.name, node])),
      ),
    ];
  }
}

/**
 * Rich model around an {@link ApiDoc} snapshot.
 *
 * Collocates symbol flattening, fuzzy/exact symbol resolution, cross-reference
 * lookup, navigation tree construction, output path disambiguation/validation,
 * and `fino doc show` formatting.
 */
export class ApiDocModel {
  readonly api: ApiDoc;
  #flat: FlatSymbol[] | undefined;

  constructor(api: ApiDoc) {
    this.api = api;
  }

  static from(api: ApiDoc): ApiDocModel {
    return new ApiDocModel(api);
  }

  flatten(): FlatSymbol[] {
    if (this.#flat !== undefined) return this.#flat;
    const symbols: FlatSymbol[] = [];
    for (const moduleDoc of this.api.modules) {
      for (const item of moduleDoc.exports) {
        const exportId = item.id ?? `${moduleDoc.name}.${item.name}`;
        symbols.push(
          new FlatSymbol({
            module: moduleDoc,
            export: item,
            id: exportId,
            name: item.name,
            qualifiedName: `${moduleDoc.name}.${item.name}`,
            kind: item.kind,
            signature: item.signature,
            signatures: signaturesOf(item),
            doc: item.doc,
            location: item.location,
          }),
        );
        for (const member of item.members) {
          const memberId = member.id ?? `${exportId}.${member.name}`;
          symbols.push(
            new FlatSymbol({
              module: moduleDoc,
              export: item,
              member,
              id: memberId,
              name: member.name,
              qualifiedName: `${moduleDoc.name}.${item.name}.${member.name}`,
              kind: member.kind,
              signature: member.signature,
              signatures: signaturesOf(member),
              doc: member.doc,
              location: member.location,
            }),
          );
        }
      }
    }
    this.#flat = symbols;
    return symbols;
  }

  findSymbols(query: string): FlatSymbol[] {
    return this.flatten()
      .map((symbol) => ({ symbol, score: symbol.score(query) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || compareAscii(a.symbol.id, b.symbol.id))
      .map((item) => item.symbol);
  }

  resolveSymbol(query: string): FlatSymbol | FlatSymbol[] | null {
    const symbols = this.flatten();
    const q = query.toLowerCase();
    const exact = symbols.filter(
      (symbol) =>
        symbol.id.toLowerCase() === q ||
        symbol.qualifiedName.toLowerCase() === q ||
        symbol.name.toLowerCase() === q ||
        `${symbol.export.name}.${symbol.name}`.toLowerCase() === q,
    );
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) return query.includes('.') ? exact[0]! : exact;
    const matches = this.findSymbols(query).slice(0, 8);
    if (matches.length === 1) return matches[0]!;
    return matches.length > 1 ? matches : null;
  }

  findSymbolInModule(moduleDoc: ModuleDoc, fragment: string): FlatSymbol | undefined {
    const normalized = decodeURIComponent(fragment).replace(/^#/, '');
    const symbols = this.flatten().filter((symbol) => symbol.module === moduleDoc);
    return (
      symbols.find((symbol) => symbol.id === normalized) ??
      symbols.find((symbol) => symbol.name === normalized) ??
      symbols.find((symbol) => symbol.qualifiedName === `${moduleDoc.name}.${normalized}`) ??
      symbols.find((symbol) => symbol.qualifiedName.endsWith(`.${normalized}`)) ??
      symbols.find((symbol) => symbol.id.endsWith(`.${normalized}`))
    );
  }

  resolveSourceModule(sourcePath: string, hrefPath: string): ModuleDoc | undefined {
    const currentDir = dirname(normalizeDocPath(sourcePath)).toString();
    const target =
      hrefPath.startsWith('./') || hrefPath.startsWith('../')
        ? normalizeRelativePath(currentDir === '.' ? hrefPath : `${currentDir}/${hrefPath}`)
        : normalizeDocPath(hrefPath);
    return this.api.modules.find((moduleDoc) => normalizeDocPath(moduleDoc.path) === target);
  }

  resolveSourceGuide(sourcePath: string, hrefPath: string): GuideDoc | undefined {
    const currentDir = dirname(normalizeDocPath(sourcePath)).toString();
    const target =
      hrefPath.startsWith('./') || hrefPath.startsWith('../')
        ? normalizeRelativePath(currentDir === '.' ? hrefPath : `${currentDir}/${hrefPath}`)
        : normalizeDocPath(hrefPath);
    return (this.api.guides ?? []).find((guide) => normalizeDocPath(guide.path) === target);
  }

  navTree(): DocsNavNode[] {
    const guideEntries: SidebarEntry[] = (this.api.guides ?? [])
      .map((guide) => ({
        label: guide.title,
        href: guide.href,
        kind: 'guide' as const,
        ...(guide.weight === undefined ? {} : { weight: guide.weight }),
      }))
      .sort((a, b) => compareAscii(a.href, b.href));
    const apiEntries: SidebarEntry[] = this.api.modules
      .map((moduleDoc) => ({
        label: moduleDoc.name.split('/').pop() ?? moduleDoc.name,
        href: moduleHref(moduleDoc),
        kind: 'api' as const,
      }))
      .sort((a, b) => compareAscii(a.href, b.href));
    return [
      ...SidebarNode.buildTree(guideEntries, 'Docs'),
      ...SidebarNode.buildTree(apiEntries, 'API Reference'),
    ].map((node) => node.toNavNode());
  }

  disambiguateGuideOutputPaths(): void {
    const directoryModuleHrefs = new Set(
      this.api.modules
        .filter((moduleDoc) => moduleDoc.outputPath !== undefined)
        .map((moduleDoc) => moduleHref(moduleDoc)),
    );
    if (directoryModuleHrefs.size === 0) return;
    const claimedGuideHrefs = new Set<string>();
    for (const guide of this.api.guides ?? []) {
      if (directoryModuleHrefs.has(guide.href)) {
        guide.href = nestedIndexHref(guide.href);
      }
      while (directoryModuleHrefs.has(guide.href) || claimedGuideHrefs.has(guide.href)) {
        guide.href = nestedIndexHref(guide.href);
      }
      claimedGuideHrefs.add(guide.href);
    }
  }

  validateOutputPaths(format: string): void {
    const claims = new Map<string, string>();
    const claim = (path: string, owner: string) => {
      const existing = claims.get(path);
      if (existing)
        throw new Error(`fino doc: output path collision for ${path} (${existing} and ${owner})`);
      claims.set(path, owner);
    };
    for (const moduleDoc of this.api.modules) {
      if (format === 'markdown' || format === 'both')
        claim(moduleHref(moduleDoc).replace(/\.html$/i, '.md'), `module ${moduleDoc.name}`);
      if (format === 'html' || format === 'both')
        claim(moduleHref(moduleDoc), `module ${moduleDoc.name}`);
    }
    for (const guide of this.api.guides ?? []) {
      if (format === 'markdown' || format === 'both')
        claim(guide.href.replace(/\.html$/i, '.md'), `guide ${guide.path}`);
      if (format === 'html' || format === 'both') claim(guide.href, `guide ${guide.path}`);
    }
  }

  expectedOutputs(format: string): Set<string> {
    const outputs = new Set<string>([API_JSON_NAME, DOCS_DB_NAME]);
    for (const moduleDoc of this.api.modules) {
      if (format === 'markdown' || format === 'both')
        outputs.add(moduleHref(moduleDoc).replace(/\.html$/i, '.md'));
      if (format === 'html' || format === 'both') outputs.add(moduleHref(moduleDoc));
    }
    for (const guide of this.api.guides ?? []) {
      if (format === 'markdown' || format === 'both')
        outputs.add(guide.href.replace(/\.html$/i, '.md'));
      if (format === 'html' || format === 'both') outputs.add(guide.href);
    }
    if (format === 'html' || format === 'both') {
      outputs.add('index.html');
      outputs.add(DOCS_CSS_NAME);
      outputs.add(DOCS_JS_NAME);
    }
    return outputs;
  }

  renderShowResult(symbol: string): string | undefined {
    const resolved = this.resolveSymbol(symbol);
    if (resolved === null) return undefined;
    if (Array.isArray(resolved)) return renderCandidates('Multiple matches:', resolved);
    const loc = `${basename(resolved.module.path)}:${resolved.location.line}:${resolved.location.column}`;
    return resolved.renderMarkdown() + `\n\n_Source: ${loc}_\n`;
  }

  renderShowMiss(symbol: string): string {
    const suggestions = this.findSymbols(symbol).slice(0, 8);
    return suggestions.length === 0
      ? `No documentation found for ${symbol}\n`
      : renderCandidates(`No exact match for ${symbol}. Did you mean:`, suggestions);
  }

  show(symbol: string): { found: boolean; output: string } {
    const output = this.renderShowResult(symbol);
    return output === undefined
      ? { found: false, output: this.renderShowMiss(symbol) }
      : { found: true, output };
  }
}

function nestedIndexHref(href: string): string {
  return href.replace(/\.html$/i, '/index.html');
}

// ---------------------------------------------------------------------------
// Guide frontmatter & Markdown parsing
// ---------------------------------------------------------------------------

export async function extractGuides(files: string[]): Promise<GuideDoc[]> {
  const guides: GuideDoc[] = [];
  for (const file of files) {
    const path = normalizeDocPath(file);
    const parsed = parseGuideMarkdown(path, await readTextFile(file));
    const guide: GuideDoc = {
      id: guideId(path),
      path,
      href: guideHref(parsed.virtualPath ?? path),
      title: guideTitle(path, parsed.text),
      summary: guideSummary(parsed.text),
      text: parsed.text,
    };
    if (parsed.weight !== undefined) guide.weight = parsed.weight;
    guides.push(guide);
  }
  return guides.sort((a, b) => compareAscii(a.href, b.href));
}

export function parseGuideMarkdown(path: string, raw: string): ParsedGuideMarkdown {
  const frontmatter = extractGuideFrontmatter(path, raw);
  if (frontmatter === null) return { text: raw };
  const parsed: ParsedGuideMarkdown = { text: frontmatter.text };
  const weight = frontmatter.data['weight'];
  if (weight !== undefined) {
    if (typeof weight !== 'number' || !Number.isFinite(weight)) {
      throw new Error(`fino doc: guide ${path} frontmatter weight must be a finite number`);
    }
    parsed.weight = weight;
  }
  const virtualPath = frontmatter.data['path'];
  if (virtualPath !== undefined) {
    if (typeof virtualPath !== 'string') {
      throw new Error(`fino doc: guide ${path} frontmatter path must be a string`);
    }
    parsed.virtualPath = normalizeGuideVirtualPath(path, virtualPath);
  }
  return parsed;
}

export function normalizeGuideVirtualPath(sourcePath: string, value: string): string {
  const path = value.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!path || path.includes('\0') || path.split('/').some((part) => part === '..')) {
    throw new Error(
      `fino doc: guide ${sourcePath} frontmatter path must stay within the docs output`,
    );
  }
  if (!/\.md$/i.test(path))
    throw new Error(`fino doc: guide ${sourcePath} frontmatter path must end with .md`);
  return normalizeDocPath(path);
}

export function extractGuideFrontmatter(
  path: string,
  raw: string,
): { data: Record<string, unknown>; text: string } | null {
  if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) return null;
  const firstLineEnd = raw.startsWith('---\r\n') ? 5 : 4;
  const closeMatch = /\r?\n---(?:\r?\n|$)/.exec(raw.slice(firstLineEnd));
  if (!closeMatch) throw new Error(`fino doc: guide ${path} has unterminated frontmatter`);
  const closeStart = firstLineEnd + closeMatch.index;
  const closeEnd = firstLineEnd + closeMatch.index + closeMatch[0].length;
  const yaml = raw.slice(firstLineEnd, closeStart);
  let data: unknown;
  try {
    data = parseYaml(yaml);
  } catch (err: unknown) {
    throw new Error(
      `fino doc: guide ${path} has invalid frontmatter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (data === null) data = {};
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`fino doc: guide ${path} frontmatter must be a mapping`);
  }
  return {
    data: data as Record<string, unknown>,
    text: raw.slice(closeEnd),
  };
}

export function guideId(path: string): string {
  return `guide:${normalizeDocPath(path).replace(/\.md$/i, '')}`;
}

export function guideHref(path: string): string {
  return normalizeDocPath(path).replace(/\.md$/i, '.html');
}

export function guideTitle(path: string, markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#\s+(.+)$/.exec(line.trim());
    if (match) return plainMarkdownText(match[1]!).trim() || basename(path).replace(/\.md$/i, '');
  }
  return basename(path).replace(/\.md$/i, '').replace(/[-_]+/g, ' ');
}

export function guideSummary(markdown: string): string {
  const lines: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^#/.test(trimmed) || /^\[.+\]:/.test(trimmed)) {
      if (lines.length > 0) break;
      continue;
    }
    lines.push(trimmed);
  }
  const summary = plainMarkdownText(lines.join(' ')).trim();
  return summary.length > 180 ? summary.slice(0, 177).trimEnd() + '...' : summary;
}

export function plainMarkdownText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/[_#]/g, '')
    .replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

export function renderDocBlock(doc: DocBlock): string[] {
  return DocBlockModel.from(doc).toMarkdownLines();
}

export function renderSignatureBlock(item: { signature: string; signatures?: string[] }): string[] {
  const signatures = signaturesOf(item);
  return ['```ts', ...signatures, '```'];
}

export function renderMember(member: DocMember): string {
  const lines = [`### ${member.name}`, '', ...renderSignatureBlock(member)];
  const docLines = renderDocBlock(member.doc);
  if (docLines.length > 0) lines.push('', ...docLines);
  return lines.join('\n');
}

export function renderExport(item: DocExport): string {
  const lines = [`## ${item.name}`, '', ...renderSignatureBlock(item)];
  const reExportLines = renderReExportMarkdown(item);
  if (reExportLines.length > 0) lines.push('', ...reExportLines);
  const docLines = renderDocBlock(item.doc);
  if (docLines.length > 0) lines.push('', ...docLines);
  for (const member of item.members) lines.push('', renderMember(member));
  return lines.join('\n');
}

function renderReExportMarkdown(item: DocExport): string[] {
  if (item.reExport?.mode !== 'link') return [];
  const target =
    item.reExport.sourceId ?? `${item.reExport.sourceModule}.${item.reExport.sourceName}`;
  return [`Re-exported from \`${target}\`.`];
}

export function renderModule(moduleDoc: ModuleDoc): string {
  const lines = [`# ${moduleDoc.name}`];
  const moduleLines = renderDocBlock(moduleDoc.doc);
  if (moduleLines.length > 0) lines.push('', ...moduleLines);
  for (const item of moduleDoc.exports) lines.push('', renderExport(item));
  return lines.join('\n') + '\n';
}

export function renderFlatSymbol(symbol: FlatSymbol): string {
  return symbol.renderMarkdown();
}

export function renderCandidates(title: string, candidates: FlatSymbol[]): string {
  return (
    [
      title,
      '',
      ...candidates.map((symbol) => `${symbol.id} (${symbol.kind}) - ${symbol.signature}`),
    ].join('\n') + '\n'
  );
}

export function firstSummary(doc: DocBlock): string {
  return DocBlockModel.from(doc).firstSummary();
}

export function collectMarkdownReferences(doc: DocBlock): Record<string, string> {
  return DocBlockModel.from(doc).collectMarkdownReferences();
}

// ---------------------------------------------------------------------------
// HTML rendering, link/asset resolution, and themed site generation
// ---------------------------------------------------------------------------

export function renderDocHtml(
  doc: DocBlock,
  ctx: HtmlRenderContext,
  headingOffset: number,
): string {
  const markdownOptions: MarkdownOptions = {
    headingOffset,
    references: collectMarkdownReferences(doc),
    resolveLink: buildLinkResolver(ctx.model, ctx.module),
    renderCode: (code, lang) => renderCodeHtml(lang, code, ctx),
  };
  const blocks = doc.blocks ?? [];
  if (blocks.length === 0) {
    return renderDocBlock(doc)
      .map((line) => {
        if (line.startsWith('@'))
          return `<p class="tag">${renderInlineHtml(line, markdownOptions)}</p>`;
        if (line.trim() === '') return '';
        return renderHtml(line, markdownOptions);
      })
      .filter(Boolean)
      .join('\n');
  }
  return blocks
    .map((block) => {
      if (block.kind === 'paragraph' && block.text) return renderHtml(block.text, markdownOptions);
      if (block.kind === 'code') return renderCodeHtml(block.lang ?? '', block.code ?? '');
      if (block.kind === 'param') {
        const name = block.name ? ` <code>${escapeHtml(block.name)}</code>` : '';
        return `<p class="tag">Parameter${name}: ${renderInlineHtml(block.description ?? '', markdownOptions)}</p>`;
      }
      if (block.kind === 'returns')
        return `<p class="tag">Returns: ${renderInlineHtml(block.description ?? '', markdownOptions)}</p>`;
      if (block.kind === 'throws')
        return `<p class="tag">Throws: ${renderInlineHtml(block.description ?? '', markdownOptions)}</p>`;
      if (block.description)
        return `<p class="tag">${renderInlineHtml(block.description, markdownOptions)}</p>`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

export function renderCodeHtml(lang: string, code: string, ctx?: HighlightContext): string {
  const label = lang ? ` class="language-${escapeHtml(lang)}"` : '';
  const highlightOptions =
    ctx?.linkIdentifiers === true
      ? { resolveIdentifier: (name: string) => signatureIdentifierHref(name, ctx) }
      : undefined;
  const body = shouldHighlightLanguage(lang)
    ? renderHighlightedTypeScript(code, highlightOptions)
    : escapeHtml(code);
  return `<pre><code${label}>${body}</code></pre>`;
}

function signatureIdentifierHref(name: string, ctx: HtmlRenderContext): string | undefined {
  if (!/^[A-Z]/.test(name) && !MDN_SIGNATURE_TYPES[name]) return undefined;
  const symbols = ctx.model.flatten();
  const local =
    symbols.find((symbol) => symbol.module === ctx.module && symbol.name === name) ??
    symbols.find(
      (symbol) => symbol.module === ctx.module && symbol.qualifiedName.endsWith(`.${name}`),
    ) ??
    symbols.find((symbol) => symbol.name === name) ??
    symbols.find((symbol) => symbol.qualifiedName.endsWith(`.${name}`));
  if (local) return local.href(ctx.currentHref);
  return MDN_SIGNATURE_TYPES[name];
}

export function toHtmlModule(model: ApiDocModel, moduleDoc: ModuleDoc): HtmlModule {
  const href = moduleHref(moduleDoc);
  const ctx: HtmlRenderContext = {
    model,
    api: model.api,
    module: moduleDoc,
    currentHref: href,
  };
  const exports = moduleDoc.exports.map((item) => toHtmlExport(item, ctx));
  const summary = firstSummary(moduleDoc.doc);
  const groups = groupHtmlItems(exports);
  const symbolIndexHtml = renderSymbolIndexHtml(moduleDoc);
  return {
    name: moduleDoc.name,
    id: slug(moduleDoc.id ?? moduleDoc.name),
    title: moduleDoc.name,
    path: projectRelativePath(moduleDoc.path),
    href,
    exportCount: moduleDoc.exports.length,
    summary,
    summaryHtml: renderInlineHtml(summary, { resolveLink: buildLinkResolver(model, moduleDoc) }),
    docHtml: renderDocHtml(moduleDoc.doc, ctx, 1),
    symbolIndexHtml,
    hasSymbolIndex: symbolIndexHtml.length > 0,
    groups,
    hasGroups: groups.length > 0,
  };
}

export function toHtmlGuide(model: ApiDocModel, guide: GuideDoc): HtmlGuide {
  const markdown = stripFirstHeading(guide.text);
  const markdownOptions: MarkdownOptions = {
    headingOffset: 0,
    resolveLink: buildSourceLinkResolver(model, guide.path, guide.href),
    renderCode: (code, lang) => renderCodeHtml(lang, code),
  };
  const headings = collectGuideHeadings(markdown, markdownOptions);
  const html = addGuideHeadingAnchors(renderHtml(markdown, markdownOptions), headings);
  const pageIndexHtml = renderGuideHeadingIndexHtml(headings);
  return {
    id: slug(guide.id),
    title: guide.title,
    path: projectRelativePath(guide.path),
    href: guide.href,
    html,
    pageIndexHtml,
    hasPageIndex: pageIndexHtml.length > 0,
  };
}

function collectGuideHeadings(markdown: string, options: MarkdownOptions): GuideHeading[] {
  const headings: GuideHeading[] = [];
  const seen = new Map<string, number>();
  const visit = (nodes: MarkdownNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'heading') {
        const level = Math.min(6, Math.max(1, node.level + (options.headingOffset ?? 0)));
        const base = slug(plainMarkdownText(node.text).trim() || 'section');
        const count = seen.get(base) ?? 0;
        seen.set(base, count + 1);
        headings.push({
          id: count === 0 ? base : `${base}-${count + 1}`,
          level,
          titleHtml: renderInlineHtml(node.text, options),
        });
      } else if (node.kind === 'blockquote') {
        visit(node.nodes);
      }
    }
  };
  visit(parseMarkdown(markdown).nodes);
  return headings;
}

function addGuideHeadingAnchors(html: string, headings: GuideHeading[]): string {
  let index = 0;
  return html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (match, level: string, body: string) => {
    const heading = headings[index++];
    if (!heading) return match;
    return `<h${level} id="${escapeHtml(heading.id)}">${body}</h${level}>`;
  });
}

function renderGuideHeadingIndexHtml(headings: GuideHeading[]): string {
  if (headings.length === 0) return '';
  const items = headings
    .map(
      (heading) =>
        `<li class="docs-page-index-heading docs-page-index-heading-${heading.level}"><a href="#${escapeHtml(heading.id)}">${heading.titleHtml}</a></li>`,
    )
    .join('');
  return `<nav class="docs-page-index" aria-label="Page table of contents"><p class="docs-page-index-title">On This Page</p><ul>${items}</ul></nav>`;
}

function renderSymbolIndexHtml(moduleDoc: ModuleDoc): string {
  if (moduleDoc.exports.length === 0) return '';
  const items = moduleDoc.exports
    .map((item) => {
      const href = `#${escapeHtml(slug(item.id ?? item.name))}`;
      const members =
        item.members.length === 0
          ? ''
          : `<ul class="docs-page-index-members">${item.members
              .map((member) => {
                const memberHref = `#${escapeHtml(slug(member.id ?? member.name))}`;
                return `<li><a href="${memberHref}">${escapeHtml(member.name)}</a></li>`;
              })
              .join('')}</ul>`;
      return `<li><a href="${href}">${escapeHtml(item.name)}</a>${members}</li>`;
    })
    .join('');
  return `<nav class="docs-page-index" aria-label="Page symbol index"><p class="docs-page-index-title">On This Page</p><ul>${items}</ul></nav>`;
}

function stripFirstHeading(markdown: string): string {
  return markdown.replace(/^\s*#\s+.+(?:\r?\n|$)/, '');
}

export async function renderReadmeHtml(model: ApiDocModel): Promise<string> {
  const readmePath = `${cwd().replace(/\/+$/, '')}/README.md`;
  if (!(await pathExists(readmePath)))
    return '<h1>API Documentation</h1>\n<p class="muted">No README.md found.</p>';
  const assets = new Map<string, SourceAssetRef>();
  const html = renderHtml(await readTextFile(readmePath), {
    headingOffset: 0,
    resolveLink: buildSourceLinkResolver(model, 'README.md', 'index.html', undefined, { assets }),
    renderCode: (code, lang) => renderCodeHtml(lang, code),
  });
  await copySourceAssets(assets);
  return html;
}

export function buildLinkResolver(
  model: ApiDocModel,
  moduleDoc: ModuleDoc,
): (href: string, label: string) => string | undefined {
  return buildSourceLinkResolver(model, moduleDoc.path, moduleHref(moduleDoc), moduleDoc);
}

export function buildSourceLinkResolver(
  model: ApiDocModel,
  sourcePath: string,
  outputHref: string,
  moduleDoc?: ModuleDoc,
  options: SourceLinkResolverOptions = {},
): (href: string, label: string) => string | undefined {
  return (href) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href;
    const [pathPart = '', fragment = ''] = href.split('#', 2);
    if (!pathPart && fragment && moduleDoc) {
      const symbol = model.findSymbolInModule(moduleDoc, fragment);
      return symbol ? symbol.href(outputHref) : href;
    }
    const targetGuide = pathPart ? model.resolveSourceGuide(sourcePath, pathPart) : undefined;
    if (targetGuide)
      return `${relativeHref(outputHref, targetGuide.href)}${fragment ? `#${slug(fragment)}` : ''}`;
    const targetModule = model.resolveSourceModule(
      moduleDoc ? moduleDoc.path : sourcePath,
      pathPart,
    );
    if (!targetModule) return rewriteSourceRelativeHref(sourcePath, outputHref, href, options);
    if (!fragment) return relativeHref(outputHref, moduleHref(targetModule));
    const symbol = model.findSymbolInModule(targetModule, fragment);
    return symbol
      ? symbol.href(outputHref)
      : `${relativeHref(outputHref, moduleHref(targetModule))}#${slug(fragment)}`;
  };
}

function rewriteSourceRelativeHref(
  sourcePath: string,
  outputHref: string,
  href: string,
  options: SourceLinkResolverOptions = {},
): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#') || href.startsWith('/'))
    return href;
  const suffixIndex = firstHrefSuffixIndex(href);
  const pathPart = suffixIndex >= 0 ? href.slice(0, suffixIndex) : href;
  const suffix = suffixIndex >= 0 ? href.slice(suffixIndex) : '';
  if (!pathPart || pathPart.startsWith('#')) return href;
  const sourceDir = dirname(normalizeDocPath(sourcePath)).toString();
  const targetPath = normalizeRelativePath(
    sourceDir === '.' ? pathPart : `${sourceDir}/${pathPart}`,
  );
  const copiedAsset = sourceAssetHref(targetPath, href, options);
  if (copiedAsset) return copiedAsset;
  return relativeHref(`${DOCS_DIR_NAME}/${outputHref}`, targetPath) + suffix;
}

function sourceAssetHref(
  sourcePath: string,
  href: string,
  options: SourceLinkResolverOptions,
): string | undefined {
  if (!options.assets || !isCopyableDocAsset(sourcePath)) return undefined;
  const outputPath = normalizeDocPath(sourcePath);
  options.assets.set(outputPath, {
    sourcePath: resolve(cwd(), sourcePath).toString(),
    outputPath: resolve(docsDir(), outputPath).toString(),
  });
  return href;
}

function isCopyableDocAsset(path: string): boolean {
  return /\.(avif|gif|ico|jpe?g|png|svg|webp)$/i.test(path);
}

export async function copySourceAssets(assets: Map<string, SourceAssetRef>): Promise<void> {
  for (const asset of assets.values()) {
    if (!(await pathExists(asset.sourcePath))) continue;
    await fs.mkdirRecursive(dirname(asset.outputPath).toString());
    await fs.copyFile(asset.sourcePath, asset.outputPath);
  }
}

function firstHrefSuffixIndex(href: string): number {
  const scanner = new Scanner(href, {
    encoding: 'utf-8',
    format: 'doc-link',
  });
  while (!scanner.done) {
    if (scanner.peekCode() === 63 || scanner.peekCode() === 35) return scanner.offset;
    scanner.eat();
  }
  return -1;
}

export function toHtmlExport(item: DocExport, ctx: HtmlRenderContext): HtmlExport {
  const members = item.members.map((member) => toHtmlMember(member, ctx));
  const memberGroups = groupHtmlItems(members);
  const signatures = signaturesOf(item);
  const reExportHtml = renderReExportHtml(item, ctx);
  const docHtml = [reExportHtml, renderDocHtml(item.doc, ctx, 3)].filter(Boolean).join('\n');
  return {
    id: slug(item.id ?? item.name),
    name: item.name,
    kind: item.kind,
    titleHtml: renderSignatureTitleHtml(item.name, signatures, ctx),
    overloadsHtml: renderOverloadsHtml(signatures, ctx),
    docHtml,
    memberGroups,
    hasMemberGroups: memberGroups.length > 0,
  };
}

function renderReExportHtml(item: DocExport, ctx: HtmlRenderContext): string {
  if (item.reExport?.mode !== 'link') return '';
  const sourceId = item.reExport.sourceId;
  const source = sourceId
    ? ctx.model.flatten().find((symbol) => symbol.id === sourceId)
    : undefined;
  const label = sourceId ?? `${item.reExport.sourceModule}.${item.reExport.sourceName}`;
  if (!source) return `<p class="muted">Re-exported from <code>${escapeHtml(label)}</code>.</p>`;
  return `<p class="muted">Re-exported from <a href="${escapeHtml(source.href(ctx.currentHref))}">${escapeHtml(label)}</a>.</p>`;
}

export function toHtmlMember(member: DocMember, ctx: HtmlRenderContext): HtmlMember {
  const signatures = signaturesOf(member);
  return {
    id: slug(member.id ?? member.name),
    name: member.name,
    kind: member.kind,
    titleHtml: renderSignatureTitleHtml(member.name, signatures, ctx),
    overloadsHtml: renderOverloadsHtml(signatures, ctx),
    docHtml: renderDocHtml(member.doc, ctx, 5),
  };
}

function groupHtmlItems<T extends { kind: string }>(items: T[]): HtmlGroup<T>[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const title = displayKind(item.kind);
    const group = groups.get(title);
    if (group) group.push(item);
    else groups.set(title, [item]);
  }
  return [...groups].map(([title, groupItems]) => ({
    title,
    items: groupItems,
  }));
}

function displayKind(kind: string): string {
  const normalized = kind.replace(/-/g, ' ');
  const special: Record<string, string> = {
    class: 'Classes',
    const: 'Constants',
    constructor: 'Constructors',
    enum: 'Enums',
    function: 'Functions',
    getter: 'Getters',
    interface: 'Interfaces',
    method: 'Methods',
    namespace: 'Namespaces',
    property: 'Properties',
    'readonly-property': 'Readonly Properties',
    'static-property': 'Static Properties',
    'static-readonly-property': 'Static Readonly Properties',
    setter: 'Setters',
    type: 'Types',
    variable: 'Variables',
  };
  if (special[kind]) return special[kind]!;
  return (
    normalized
      .split(/\s+/)
      .map((word) => word.slice(0, 1).toUpperCase() + word.slice(1))
      .join(' ') + 's'
  );
}

function renderSignatureTitleHtml(
  name: string,
  signatures: string[],
  ctx: HtmlRenderContext,
): string {
  return `<code>${renderHighlightedTypeScript(signatures[0] ?? name, {
    resolveIdentifier: (ident) => signatureIdentifierHref(ident, ctx),
  })}</code>`;
}

function renderOverloadsHtml(signatures: string[], ctx: HtmlRenderContext): string {
  if (signatures.length <= 1) return '';
  return renderCodeHtml('ts', signatures.join('\n'), {
    ...ctx,
    linkIdentifiers: true,
  });
}

export async function docsPageItems(
  model: ApiDocModel,
  title: string,
): Promise<Array<Record<string, PortableValue>>> {
  const items: Array<Record<string, PortableValue>> = [];
  for (const moduleDoc of model.api.modules) {
    const htmlModule = toHtmlModule(model, moduleDoc);
    items.push({
      page: {
        kind: 'module',
        href: htmlModule.href,
        title: moduleDoc.name,
        module: moduleDoc,
      },
      prepared: {
        contentHtml: renderStatic(() => h(ModuleBody, { module: htmlModule }), htmlSink()),
        pageIndexHtml: htmlModule.symbolIndexHtml,
        module: htmlModule,
      },
    } as unknown as Record<string, PortableValue>);
  }
  for (const guide of model.api.guides ?? []) {
    const htmlGuide = toHtmlGuide(model, guide);
    items.push({
      page: {
        kind: 'guide',
        href: guide.href,
        title: guide.title,
        guide,
      },
      prepared: {
        contentHtml: renderStatic(() => h(GuideBody, { guide: htmlGuide }), htmlSink()),
        pageIndexHtml: htmlGuide.pageIndexHtml,
        guide: htmlGuide,
      },
    } as unknown as Record<string, PortableValue>);
  }
  items.push({
    page: { kind: 'index', href: 'index.html', title },
    prepared: {
      contentHtml: await renderReadmeHtml(model),
      pageIndexHtml: '',
    },
  } as unknown as Record<string, PortableValue>);
  return items;
}

export async function renderThemedPages(
  model: ApiDocModel,
  title: string,
  theme: string,
): Promise<Array<{ href: string; html: string }>> {
  const items = await docsPageItems(model, title);
  const site = {
    title,
    nav: model.navTree(),
    cssHref: DOCS_CSS_NAME,
    scriptHref: DOCS_JS_NAME,
    modules: model.api.modules,
    guides: model.api.guides ?? [],
  };
  const trees = await renderRealmAll(theme, {
    shared: { site } as unknown as Record<string, PortableValue>,
    items,
  });
  return trees.map((tree, index) => ({
    href: (items[index]!.page as unknown as { href: string }).href,
    html: `<!doctype html>${renderToHtml(tree as unknown as VNode)}`,
  }));
}

// ---------------------------------------------------------------------------
// Project title inference and output pruning
// ---------------------------------------------------------------------------

export async function inferDocsTitle(): Promise<string> {
  const root = cwd().replace(/\/+$/, '');
  const packageTitle = await inferPackageJsonTitle(`${root}/package.json`);
  if (packageTitle !== undefined) return packageTitle;
  const cargoTitle = await inferCargoPackageTitle(`${root}/Cargo.toml`);
  if (cargoTitle !== undefined) return cargoTitle;
  return 'API';
}

async function inferPackageJsonTitle(path: string): Promise<string | undefined> {
  if (!(await pathExists(path))) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(await readTextFile(path));
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  for (const key of ['title', 'displayName', 'name']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

async function inferCargoPackageTitle(path: string): Promise<string | undefined> {
  if (!(await pathExists(path))) return undefined;
  let inPackage = false;
  for (const line of (await readTextFile(path)).split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (section) {
      inPackage = section[1] === 'package';
      continue;
    }
    if (!inPackage) continue;
    const name = /^\s*name\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (name && name[1]!.trim().length > 0) return name[1]!.trim();
  }
  return undefined;
}

export async function pruneGeneratedOutputs(expected: Set<string>): Promise<void> {
  const root = docsDir();
  if (!(await pathExists(root))) return;
  await pruneGeneratedOutputsIn(root, expected);
}

async function pruneGeneratedOutputsIn(dirPath: string, expected: Set<string>): Promise<void> {
  const dir = await fs.dir(dirPath);
  for (const child of await dir.entries()) {
    const path = child.path.toString();
    const rel = normalizeDocPath(path).replace(
      new RegExp(`^${escapeRegExp(normalizeDocPath(docsDir()))}/?`),
      '',
    );
    if (child.isDirectory()) {
      await pruneGeneratedOutputsIn(path, expected);
      if (await isEmptyDirectory(path)) await fs.rmdir(path);
      continue;
    }
    if (expected.has(rel)) continue;
    if (isPrunableDocOutput(rel)) await fs.unlink(path);
  }
}

async function isEmptyDirectory(path: string): Promise<boolean> {
  const dir = await fs.dir(path);
  return (await dir.entries()).length === 0;
}

function isPrunableDocOutput(path: string): boolean {
  return (
    /\.(html|md)$/i.test(path) ||
    path === API_JSON_NAME ||
    path === DOCS_CSS_NAME ||
    path === DOCS_JS_NAME
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/** Write Markdown, HTML, assets, and `api.json` for a built `ApiDocModel`. */
export async function writeStaticSite(
  model: ApiDocModel,
  options: { outDir: string; format: string; title: string; theme: string; apiPath: string },
): Promise<string[]> {
  const { outDir, format, title, theme, apiPath } = options;
  const written: string[] = [];
  if (format === 'html' || format === 'both') {
    const cssPath = `${outDir}/${DOCS_CSS_NAME}`;
    const jsPath = `${outDir}/${DOCS_JS_NAME}`;
    await writeTextFile(cssPath, DOCS_HTML_CSS + '\n');
    await writeTextFile(jsPath, DOCS_CLIENT_JS.trimStart());
    written.push(`Wrote ${cssPath}`);
    written.push(`Wrote ${jsPath}`);
  }
  if (format === 'markdown' || format === 'both') {
    for (const moduleDoc of model.api.modules) {
      const markdownPath = `${outDir}/${moduleHref(moduleDoc).replace(/\.html$/i, '.md')}`;
      await fs.mkdirRecursive(dirname(markdownPath).toString());
      await writeTextFile(markdownPath, renderModule(moduleDoc));
      written.push(`Wrote ${markdownPath}`);
    }
    for (const guide of model.api.guides ?? []) {
      const markdownPath = `${outDir}/${guide.href.replace(/\.html$/i, '.md')}`;
      await fs.mkdirRecursive(dirname(markdownPath).toString());
      await writeTextFile(markdownPath, guide.text);
      written.push(`Wrote ${markdownPath}`);
    }
  }
  if (format === 'html' || format === 'both') {
    for (const page of await renderThemedPages(model, title, theme)) {
      const htmlPath = `${outDir}/${page.href}`;
      await fs.mkdirRecursive(dirname(htmlPath).toString());
      await writeTextFile(htmlPath, page.html);
      written.push(`Wrote ${htmlPath}`);
    }
  }
  await fs.mkdirRecursive(dirname(apiPath).toString());
  await writeTextFile(apiPath, JSON.stringify(model.api, null, 2) + '\n');
  written.push(`Wrote ${apiPath}`);
  return written;
}
