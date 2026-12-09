/**
 * Benchmarks for fino:format/markdown
 *
 * Run with: cargo run -- bench benchmarks/format/markdown.bench.ts
 */
import { parse, renderHtml, renderInlineHtml, stringify } from 'fino:format/markdown';
import { bench } from 'fino:bench';
const markdown = ['# Title', '', 'Hello **world**.', '', '- one', '- two'].join('\n');
const parsed = parse(markdown);
bench('format/markdown', (b) => {
  b.measure('parse', () => parse(markdown));
  b.measure('renderHtml', () => renderHtml(markdown));
  b.measure('stringify', () => stringify(parsed));
  b.measure('renderInlineHtml', () => renderInlineHtml('Hello **world**'));
});
