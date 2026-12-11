/**
 * Benchmarks for fino:database/sql and `sql` tagged template fragments.
 *
 * Covers `.sql` module parsing, compiling, TypeScript source emission,
 * runtime parameter binding & dialect rendering (sqlite `?` vs postgres `$N`),
 * and `sql\`...\`` tagged template composition.
 *
 * Run with: ./target/release/fino bench benchmarks/database/sql.bench.ts
 */
import { sql } from 'fino:database';
import {
  compileSqlModule,
  escapeSqlLiteral,
  parseSqlModule,
  toSqlModuleSource,
} from 'fino:database/sql';
import { bench } from 'fino:bench';

const SQL_MODULE_TEXT = `
-- dialect: postgres
-- import type { UserFilter } from './types.ts'

-- function findUserById(id: number)
-- Look up one active user by primary key.
SELECT id, email, name, role, created_at
FROM users
WHERE id = {{ id }} AND deleted_at IS NULL;

-- function searchOrders(filter: UserFilter)
-- Search orders with composite filters and pagination.
SELECT o.id, o.user_id, o.total_cents, o.status, o.created_at
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE u.tenant_id = {{ filter.tenantId }}
  AND o.status = {{ filter.status }}
  AND o.total_cents >= {{ filter.minCents }}
  AND o.total_cents <= {{ filter.maxCents }}
  AND o.created_at >= {{ filter.since }}
ORDER BY {{! filter.orderBy }}
LIMIT {{ filter.limit }} OFFSET {{ filter.offset }};

-- function bulkInsertEvents(a: string, b: string, c: number, d: number, e: string, f: boolean)
INSERT INTO audit_events (tenant, actor, code, latency_ms, detail, ok)
VALUES (?, ?, ?, ?, ?, ?);
`;

const PARSED_IR = parseSqlModule(SQL_MODULE_TEXT, { source: 'queries.sql' });
const COMPILED = compileSqlModule(PARSED_IR);

const SAMPLE_FILTER = {
  tenantId: 'tenant-acme',
  status: 'paid',
  minCents: 1000,
  maxCents: 500000,
  since: '2026-01-01T00:00:00Z',
  orderBy: 'o.created_at DESC',
  limit: 50,
  offset: 100,
};

const IDS_32 = Array.from({ length: 32 }, (_, i) => i + 1);

bench('database/sql module pipeline', (b) => {
  b.measure('parseSqlModule (3 functions)', () =>
    parseSqlModule(SQL_MODULE_TEXT, { source: 'queries.sql' }),
  );
  b.measure('compileSqlModule', () => compileSqlModule(PARSED_IR));
  b.measure('toSqlModuleSource', () => toSqlModuleSource(PARSED_IR));
  b.measure('escapeSqlLiteral', () => escapeSqlLiteral("O'Brien & Co. — 'quoted'"));
});

bench('database/sql runtime query rendering', (b) => {
  b.measure('compiled searchOrders (sqlite ?)', () => {
    const q = COMPILED.searchOrders!(SAMPLE_FILTER);
    return q.text('sqlite');
  });

  b.measure('compiled searchOrders (postgres $N)', () => {
    const q = COMPILED.searchOrders!(SAMPLE_FILTER);
    return q.text('postgres');
  });

  b.measure('compiled bulkInsertEvents (6 positional params)', () => {
    const q = COMPILED.bulkInsertEvents!('acme', 'ada', 200, 14, 'created', true);
    return q.text('postgres');
  });

  b.measure('sql template tag (nested fragments + 32 bound params)', () => {
    const clause = sql`tenant_id = ${'acme'} AND status = ${'active'}`;
    const q = sql`SELECT * FROM items WHERE ${clause} AND id IN (${IDS_32[0]}, ${IDS_32[1]}, ${IDS_32[2]}, ${IDS_32[3]}, ${IDS_32[4]}, ${IDS_32[5]}, ${IDS_32[6]}, ${IDS_32[7]}, ${IDS_32[8]}, ${IDS_32[9]}, ${IDS_32[10]}, ${IDS_32[11]}, ${IDS_32[12]}, ${IDS_32[13]}, ${IDS_32[14]}, ${IDS_32[15]})`;
    return q.text('postgres');
  });
});
