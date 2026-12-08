import { describe, it } from 'fino:test/test';
import { sqlRegions } from 'internal:database/lexer';

function split(text: string): Array<[string, string]> {
  return sqlRegions(text).map((region: { kind: string; start: number; end: number }) => [
    region.kind,
    text.slice(region.start, region.end),
  ]);
}

describe('internal:database/lexer', () => {
  it('separates code from strings, identifiers, and comments', (t) => {
    t.deepEqual(split(`SELECT 'a''?' , "c""?" -- x?\n/* a /* b */ ? */ ?`), [
      ['code', 'SELECT '],
      ['string', "'a''?'"],
      ['code', ' , '],
      ['identifier', '"c""?"'],
      ['code', ' '],
      ['comment', '-- x?'],
      ['code', '\n'],
      ['comment', '/* a /* b */ ? */'],
      ['code', ' ?'],
    ]);
  });

  it('honors backslash escapes only in E strings', (t) => {
    t.deepEqual(split(`E'a\\'?' ?`), [
      ['code', 'E'],
      ['string', `'a\\'?'`],
      ['code', ' ?'],
    ]);
    t.deepEqual(split(`'a\\' ?'`), [
      ['string', `'a\\'`],
      ['code', ' ?'],
      ['string', `'`],
    ]);
    t.deepEqual(split(`TYPE'x'`)[1], ['string', `'x'`]);
  });

  it('treats dollar-quoted bodies as opaque but not positional $n parameters', (t) => {
    t.deepEqual(split('SELECT $1, $$?$$, $fn$ ? $x$ $fn$, a$b$'), [
      ['code', 'SELECT $1, '],
      ['dollar', '$$?$$'],
      ['code', ', '],
      ['dollar', '$fn$ ? $x$ $fn$'],
      ['code', ', a$b$'],
    ]);
  });

  it('extends unterminated regions to the end and covers empty input', (t) => {
    t.deepEqual(split(`a 'open ?`), [
      ['code', 'a '],
      ['string', `'open ?`],
    ]);
    t.deepEqual(split('a /* open'), [
      ['code', 'a '],
      ['comment', '/* open'],
    ]);
    t.deepEqual(split('$$ open'), [['dollar', '$$ open']]);
    t.deepEqual(split(''), []);
  });
});
