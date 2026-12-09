/**
 * Tests for internal:net/http/conditional (RFC 9110 §13 conditional requests,
 * §14 range requests) and internal:net/http/mime.
 */
import { describe, it } from 'fino:test/test';
import { evaluatePreconditions, formatHttpDate, selectRange } from 'internal:net/http/conditional';
import { contentTypeFor, DEFAULT_CONTENT_TYPE } from 'internal:net/http/mime';

const MODIFIED = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
const MODIFIED_DATE = formatHttpDate(MODIFIED);
const EARLIER = formatHttpDate(MODIFIED - 60_000);
const LATER = formatHttpDate(MODIFIED + 60_000);
const validators = { etag: '"v1"', lastModified: MODIFIED };

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe('RFC 9110 §13.2.2 precondition evaluation', () => {
  it('proceeds without conditional headers', (t) => {
    t.equal(evaluatePreconditions('GET', headers({}), validators), 'proceed');
  });
  it('If-None-Match uses weak comparison and yields 304 for GET/HEAD, 412 otherwise', (t) => {
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': '"v1"' }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('HEAD', headers({ 'if-none-match': 'W/"v1"' }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': '"a", "v1"' }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': '*' }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': '"v2"' }), validators),
      'proceed',
    );
    t.equal(
      evaluatePreconditions('PUT', headers({ 'if-none-match': '"v1"' }), validators),
      'precondition-failed',
    );
  });
  it('entity-tag lists may contain commas inside opaque tags', (t) => {
    const tagged = { etag: '"a,b"', lastModified: null };
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': '"x", "a,b"' }), tagged),
      'not-modified',
    );
    t.equal(evaluatePreconditions('GET', headers({ 'if-none-match': '"a"' }), tagged), 'proceed');
  });
  it('a malformed If-None-Match never matches', (t) => {
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-none-match': 'v1' }), validators),
      'proceed',
    );
  });
  it('If-None-Match takes precedence over If-Modified-Since', (t) => {
    t.equal(
      evaluatePreconditions(
        'GET',
        headers({ 'if-none-match': '"other"', 'if-modified-since': LATER }),
        validators,
      ),
      'proceed',
      'a non-matching tag ignores the date',
    );
  });
  it('accepts only the three HTTP-date formats and real calendar dates', (t) => {
    const check = (value: string) =>
      evaluatePreconditions('GET', headers({ 'if-modified-since': value }), validators);
    t.equal(check('Fri, 02 Jan 2026 03:04:05 GMT'), 'not-modified', 'IMF-fixdate');
    t.equal(check('Friday, 02-Jan-26 03:04:05 GMT'), 'not-modified', 'obsolete RFC 850 date');
    t.equal(check('Fri Jan  2 03:04:05 2026'), 'not-modified', 'obsolete asctime date');
    // Date.parse would accept all of these; none is an HTTP-date, so the
    // condition is ignored and the request proceeds.
    t.equal(check('2026-01-02T03:04:05Z'), 'proceed', 'ISO 8601 is not an HTTP-date');
    t.equal(check('Fri, 02 Jan 2026 03:04:05 +0000'), 'proceed', 'numeric offsets are not GMT');
    t.equal(check('Sat, 31 Feb 2026 03:04:05 GMT'), 'proceed', 'an impossible day is rejected');
    t.equal(check('Fri, 02 Jan 2026 25:04:05 GMT'), 'proceed', 'an impossible hour is rejected');
    t.equal(
      check('fri, 02 jan 2026 03:04:05 gmt'),
      'proceed',
      'HTTP-date tokens are case-sensitive',
    );
  });
  it('If-Modified-Since compares at one-second resolution and only for GET/HEAD', (t) => {
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-modified-since': MODIFIED_DATE }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-modified-since': LATER }), validators),
      'not-modified',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-modified-since': EARLIER }), validators),
      'proceed',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-modified-since': 'garbage' }), validators),
      'proceed',
    );
    t.equal(
      evaluatePreconditions('POST', headers({ 'if-modified-since': LATER }), validators),
      'proceed',
    );
  });
  it('If-Match uses strong comparison and fails with 412', (t) => {
    t.equal(evaluatePreconditions('PUT', headers({ 'if-match': '"v1"' }), validators), 'proceed');
    t.equal(evaluatePreconditions('PUT', headers({ 'if-match': '*' }), validators), 'proceed');
    t.equal(
      evaluatePreconditions('PUT', headers({ 'if-match': 'W/"v1"' }), validators),
      'precondition-failed',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-match': '"v2"' }), validators),
      'precondition-failed',
    );
    t.equal(
      evaluatePreconditions('GET', headers({ 'if-match': '"v1"' }), { etag: 'W/"v1"' }),
      'precondition-failed',
      'a weak current tag never strongly matches',
    );
  });
  it('If-Unmodified-Since applies only without If-Match', (t) => {
    t.equal(
      evaluatePreconditions('PUT', headers({ 'if-unmodified-since': EARLIER }), validators),
      'precondition-failed',
    );
    t.equal(
      evaluatePreconditions('PUT', headers({ 'if-unmodified-since': LATER }), validators),
      'proceed',
    );
    t.equal(
      evaluatePreconditions(
        'PUT',
        headers({ 'if-match': '"v1"', 'if-unmodified-since': EARLIER }),
        validators,
      ),
      'proceed',
      'a passing If-Match skips the date check',
    );
  });
  it('missing validators make date and tag conditions inapplicable', (t) => {
    t.equal(evaluatePreconditions('GET', headers({ 'if-modified-since': LATER }), {}), 'proceed');
    t.equal(evaluatePreconditions('GET', headers({ 'if-none-match': '"v1"' }), {}), 'proceed');
  });
});

describe('RFC 9110 §14 range selection', () => {
  const pick = (range: string, length = 100, extra: Record<string, string> = {}, method = 'GET') =>
    selectRange(method, headers({ range, ...extra }), validators, length);
  it('selects a single bounded, open-ended, or suffix range', (t) => {
    t.deepEqual(pick('bytes=0-9'), { kind: 'range', start: 0, end: 9 });
    t.deepEqual(pick('bytes=90-'), { kind: 'range', start: 90, end: 99 });
    t.deepEqual(pick('bytes=-10'), { kind: 'range', start: 90, end: 99 });
    t.deepEqual(
      pick('bytes=-500'),
      { kind: 'range', start: 0, end: 99 },
      'suffix longer than body',
    );
    t.deepEqual(
      pick('bytes=50-500'),
      { kind: 'range', start: 50, end: 99 },
      'last clamps to length',
    );
    t.deepEqual(
      pick('BYTES = 1-1'),
      { kind: 'range', start: 1, end: 1 },
      'unit is case-insensitive',
    );
  });
  it('reports unsatisfiable ranges', (t) => {
    t.deepEqual(pick('bytes=100-'), { kind: 'unsatisfiable' });
    t.deepEqual(pick('bytes=200-300, 150-'), { kind: 'unsatisfiable' });
    t.deepEqual(pick('bytes=-0'), { kind: 'unsatisfiable' });
    t.deepEqual(pick('bytes=0-', 0), { kind: 'unsatisfiable' }, 'empty representation');
  });
  it('ignores invalid, foreign-unit, multi-range, and non-GET ranges', (t) => {
    t.deepEqual(pick('bytes=9-0'), { kind: 'full' });
    t.deepEqual(pick('bytes=a-b'), { kind: 'full' });
    t.deepEqual(pick('bytes=5'), { kind: 'full' });
    t.deepEqual(pick('items=0-1'), { kind: 'full' });
    t.deepEqual(pick('bytes='), { kind: 'full' });
    t.deepEqual(pick('bytes=0-1, 5-6'), { kind: 'full' });
    t.deepEqual(pick('bytes=0-1', 100, {}, 'HEAD'), { kind: 'full' });
    t.deepEqual(selectRange('GET', headers({}), validators, 100), { kind: 'full' });
  });
  it('If-Range keeps the range only for a strong tag or exact date match', (t) => {
    t.deepEqual(pick('bytes=0-1', 100, { 'if-range': '"v1"' }), {
      kind: 'range',
      start: 0,
      end: 1,
    });
    t.deepEqual(pick('bytes=0-1', 100, { 'if-range': '"v2"' }), { kind: 'full' });
    t.deepEqual(pick('bytes=0-1', 100, { 'if-range': 'W/"v1"' }), { kind: 'full' });
    t.deepEqual(pick('bytes=0-1', 100, { 'if-range': MODIFIED_DATE }), {
      kind: 'range',
      start: 0,
      end: 1,
    });
    t.deepEqual(pick('bytes=0-1', 100, { 'if-range': LATER }), { kind: 'full' });
  });
});

describe('HTTP media types', () => {
  it('maps common extensions and defaults to application/octet-stream', (t) => {
    t.equal(contentTypeFor('/a/index.HTML'), 'text/html; charset=utf-8');
    t.equal(contentTypeFor('app.mjs'), 'text/javascript; charset=utf-8');
    t.equal(contentTypeFor('x.wasm'), 'application/wasm');
    t.equal(contentTypeFor('font.woff2'), 'font/woff2');
    t.equal(contentTypeFor('/dir.d/README'), DEFAULT_CONTENT_TYPE);
    t.equal(contentTypeFor('/.env'), DEFAULT_CONTENT_TYPE);
    t.equal(contentTypeFor('x.constructor'), DEFAULT_CONTENT_TYPE, 'no prototype lookups');
  });
  it('applies overrides before the built-in table', (t) => {
    t.equal(contentTypeFor('notes.md', { md: 'text/plain' }), 'text/plain');
    t.equal(contentTypeFor('x.custom', { custom: 'application/x-custom' }), 'application/x-custom');
  });
});
