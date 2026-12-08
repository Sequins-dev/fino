import { describe, it } from 'fino:test/test';
import { hasMultipleStatements, sqlRegions } from 'internal:database/lexer';

type Dialect = 'sqlite' | 'postgres';

function split(text: string, dialect: Dialect = 'postgres'): Array<[string, string]> {
  return sqlRegions(text, dialect).map((region: { kind: string; start: number; end: number }) => [
    region.kind,
    text.slice(region.start, region.end),
  ]);
}

describe('internal:database/lexer', () => {
  it('separates code from strings, identifiers, and comments in both dialects', (t) => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      t.deepEqual(split(`SELECT 'a''?' , "c""?" -- x?\n/* ? */ ?`, dialect), [
        ['code', 'SELECT '],
        ['string', "'a''?'"],
        ['code', ' , '],
        ['identifier', '"c""?"'],
        ['code', ' '],
        ['comment', '-- x?'],
        ['code', '\n'],
        ['comment', '/* ? */'],
        ['code', ' ?'],
      ]);
    }
  });

  it('nests block comments only in Postgres', (t) => {
    const text = '/* a /* b */ ? */ ?';
    t.deepEqual(split(text, 'postgres'), [
      ['comment', '/* a /* b */ ? */'],
      ['code', ' ?'],
    ]);
    t.deepEqual(split(text, 'sqlite'), [
      ['comment', '/* a /* b */'],
      ['code', ' ? */ ?'],
    ]);
  });

  it('quotes backtick and bracket identifiers only in SQLite', (t) => {
    t.deepEqual(split('SELECT `a?`, [b?] , ?', 'sqlite'), [
      ['code', 'SELECT '],
      ['identifier', '`a?`'],
      ['code', ', '],
      ['identifier', '[b?]'],
      ['code', ' , ?'],
    ]);
    t.deepEqual(split('SELECT arr[?]', 'postgres'), [['code', 'SELECT arr[?]']]);
  });

  it('honors backslash escapes only in Postgres E strings', (t) => {
    t.deepEqual(split(`E'a\\'?' ?`, 'postgres'), [
      ['code', 'E'],
      ['string', `'a\\'?'`],
      ['code', ' ?'],
    ]);
    t.deepEqual(split(`'a\\' ?'`, 'postgres'), [
      ['string', `'a\\'`],
      ['code', ' ?'],
      ['string', `'`],
    ]);
    t.deepEqual(split(`E'a\\' ?'`, 'sqlite'), [
      ['code', 'E'],
      ['string', `'a\\'`],
      ['code', ' ?'],
      ['string', `'`],
    ]);
    t.deepEqual(split(`TYPE'x'`)[1], ['string', `'x'`]);
  });

  it('treats Postgres dollar-quoted bodies as opaque, including Unicode tags', (t) => {
    t.deepEqual(split('SELECT $1, $$?$$, $fn$ ? $x$ $fn$, a$b$, $é$ ? $é$'), [
      ['code', 'SELECT $1, '],
      ['dollar', '$$?$$'],
      ['code', ', '],
      ['dollar', '$fn$ ? $x$ $fn$'],
      ['code', ', a$b$, '],
      ['dollar', '$é$ ? $é$'],
    ]);
    t.deepEqual(split('SELECT $$?$$', 'sqlite'), [['code', 'SELECT $$?$$']]);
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
    t.deepEqual(split('a [open', 'sqlite'), [
      ['code', 'a '],
      ['identifier', '[open'],
    ]);
    t.deepEqual(split(''), []);
  });

  it('detects multiple statements outside strings and comments', (t) => {
    t.equal(hasMultipleStatements('SELECT 1', 'sqlite'), false);
    t.equal(hasMultipleStatements('SELECT 1;  -- done\n;', 'sqlite'), false);
    t.equal(hasMultipleStatements("SELECT ';'; ", 'sqlite'), false);
    t.equal(hasMultipleStatements('SELECT 1; SELECT 2', 'sqlite'), true);
    t.equal(hasMultipleStatements("SELECT 1; 'x'", 'sqlite'), true);
    t.equal(hasMultipleStatements('SELECT $$a;b$$', 'postgres'), false);
  });
});
