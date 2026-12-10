/**
 * internal:docs/doctest — documentation code-block extractor and Realm runner.
 *
 * Extracts fenced TypeScript/JavaScript code blocks from documented symbols,
 * respects `ignore`, `no_run`, `throws`, and `should_panic` fence attributes,
 * and runs each example in an isolated `Realm`.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { resolve } from '../../file/path.ts';
import { cwd } from '../../process.ts';
import {
  extractApi,
  normalizeModuleSpecifier,
  normalizePath,
  writeTextFile,
  type ApiDoc,
  type DocBlockItem,
  type ModuleDoc,
} from './extract.ts';
import { ApiDocModel, type FlatSymbol } from './render.ts';

const fs = new DiskFileSystem();

export interface DocTestExample {
  module: ModuleDoc;
  symbol: FlatSymbol;
  block: DocBlockItem;
  index: number;
}

export interface DocTestRunResult {
  files: string[];
  runnable: number;
  ignored: number;
  message: string;
}

export function extractDocTestExamples(api: ApiDoc): DocTestExample[] {
  const examples: DocTestExample[] = [];
  for (const symbol of ApiDocModel.from(api).flatten()) {
    let index = 0;
    for (const block of symbol.doc.blocks ?? []) {
      if (block.kind !== 'code') continue;
      const lang = (block.lang ?? '').toLowerCase();
      if (lang && !['ts', 'mts', 'js', 'mjs'].includes(lang)) continue;
      index += 1;
      examples.push({
        module: symbol.module,
        symbol,
        block,
        index,
      });
    }
  }
  return examples;
}

export function docTestSpecifier(
  example: Pick<DocTestExample, 'module' | 'symbol' | 'index'>,
): string {
  const rawPath = example.module.path;
  const modulePath =
    rawPath.startsWith('/') ||
    rawPath.startsWith('file://') ||
    rawPath.startsWith('./') ||
    rawPath.startsWith('../')
      ? normalizePath(rawPath)
      : resolve(cwd(), rawPath).toString();
  const safeId = example.symbol.id.replace(/[^A-Za-z0-9_.-]/g, '_');
  const suffix = `.doc-test-${safeId}-${example.index}`;
  const slash = modulePath.lastIndexOf('/');
  const dot = modulePath.lastIndexOf('.');
  const insertAt = dot > slash ? dot : modulePath.length;
  const ext = dot > slash ? modulePath.slice(dot) : '.ts';
  return modulePath.slice(0, insertAt) + suffix + ext;
}

export function buildDocTestModuleSource(examples: DocTestExample[]): {
  source: string;
  runnable: number;
  ignored: number;
} {
  const lines = [
    `import { describe, it } from 'fino:test/test';`,
    `import { Realm } from 'fino:realm';`,
    ``,
    `describe('fino doc examples', () => {`,
  ];
  let runnable = 0;
  let ignored = 0;
  for (const example of examples) {
    const meta = (example.block.meta ?? '').split(/\s+/).filter(Boolean);
    const skip = meta.includes('ignore') || meta.includes('no_run');
    const throws =
      meta.includes('throws') || meta.includes('should_panic') || meta.includes('should-panic');
    const name = `${example.symbol.id} code block ${example.index}`;
    const code = example.block.hiddenCode || example.block.code || '';
    if (skip) ignored += 1;
    else runnable += 1;
    lines.push(
      `  it(${JSON.stringify(name)}, ${skip ? `{ skip: 'ignored' }, ` : ''}async (t) => {`,
    );
    if (skip) {
      lines.push(`    // ignored doc example`);
    } else if (throws) {
      lines.push(
        `    const realm = Realm.fromSource(${JSON.stringify(code)}, { specifier: ${JSON.stringify(docTestSpecifier(example))} });`,
      );
      lines.push(`    await t.rejects(() => realm.run(), null, 'expected example to throw');`);
    } else {
      lines.push(
        `    const realm = Realm.fromSource(${JSON.stringify(code)}, { specifier: ${JSON.stringify(docTestSpecifier(example))} });`,
      );
      lines.push(`    await realm.run();`);
    }
    lines.push(`  });`);
  }
  lines.push(`});`, ``);
  return { source: lines.join('\n'), runnable, ignored };
}

export async function runDocTests(files: string[]): Promise<DocTestRunResult> {
  if (files.length === 0) throw new Error('fino doc test: no source files specified');
  const api = await extractApi(files, false);
  const examples = extractDocTestExamples(api);
  const tempDir = `/tmp/fino-doc-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  await fs.mkdirRecursive(tempDir);
  const testPath = `${tempDir}/doc-examples.test.ts`;
  const { source, runnable, ignored } = buildDocTestModuleSource(examples);
  await writeTextFile(testPath, source);
  await import(normalizeModuleSpecifier(testPath));
  const { run } = await import('fino:test/test');
  await run({});
  const message = `${runnable} passed\n${ignored} ignored`;
  return { files, runnable, ignored, message };
}
