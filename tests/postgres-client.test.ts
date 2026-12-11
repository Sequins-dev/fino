import { describe, it } from 'fino:test/test';
import { Socket } from 'fino:net/socket';
import { PostgresDatabase, PostgresError, PostgresPool } from 'fino:database/postgres';
import { env } from 'fino:process';
import { Database } from 'fino:database';
import { queryTable } from 'fino:data/sql';
const enc = new TextEncoder();
const dec = new TextDecoder();
function i16(value: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setInt16(0, value, false);
  return out;
}
function i32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, false);
  return out;
}
function cstring(value: string): Uint8Array {
  const bytes = enc.encode(value);
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes);
  return out;
}
function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
function backend(tag: string, body = new Uint8Array()): Uint8Array {
  return concat([enc.encode(tag), i32(body.byteLength + 4), body]);
}
function rowDescription(name: string, oid: number): Uint8Array {
  return backend(
    'T',
    concat([i16(1), cstring(name), i32(0), i16(0), i32(oid), i16(4), i32(-1), i16(0)]),
  );
}
function errorResponse(code: string, message: string, severity = 'ERROR'): Uint8Array {
  return backend(
    'E',
    concat([
      enc.encode('S'),
      cstring(severity),
      enc.encode('C'),
      cstring(code),
      enc.encode('M'),
      cstring(message),
      new Uint8Array([0]),
    ]) as Uint8Array<ArrayBuffer>,
  );
}
function dataRow(value: string): Uint8Array {
  const bytes = enc.encode(value);
  return backend('D', concat([i16(1), i32(bytes.byteLength), bytes]));
}
async function readStartup(reader: any): Promise<Record<string, string>> {
  const first = await reader.readExactly(4);
  const length = new DataView(first.buffer, first.byteOffset, 4).getInt32(0, false);
  const rest = await reader.readExactly(length - 4);
  const params: Record<string, string> = {};
  let offset = 4;
  while (offset < rest.byteLength) {
    const nameEnd = rest.indexOf(0, offset);
    if (nameEnd === offset) break;
    const name = dec.decode(rest.subarray(offset, nameEnd));
    offset = nameEnd + 1;
    const valueEnd = rest.indexOf(0, offset);
    const value = dec.decode(rest.subarray(offset, valueEnd));
    offset = valueEnd + 1;
    params[name] = value;
  }
  return params;
}
async function readClientMessage(reader: any): Promise<{ tag: string; body: Uint8Array }> {
  const head = await reader.readExactly(5);
  const tag = String.fromCharCode(head[0]);
  const length = new DataView(head.buffer, head.byteOffset + 1, 4).getInt32(0, false);
  const body = length > 4 ? await reader.readExactly(length - 4) : new Uint8Array();
  return { tag, body };
}
function queryText(body: Uint8Array): string {
  return dec.decode(body.subarray(0, body.byteLength - 1));
}
function readCString(body: Uint8Array, offset: number): [string, number] {
  const end = body.indexOf(0, offset);
  return [dec.decode(body.subarray(offset, end)), end + 1];
}
function parseQueryBody(body: Uint8Array): string {
  const [, offset] = readCString(body, 0);
  const [query] = readCString(body, offset);
  return query;
}
type BindMessage = { formats: number[]; values: Array<Uint8Array | null> };
function parseBindMessage(body: Uint8Array): BindMessage {
  let [, offset] = readCString(body, 0);
  [, offset] = readCString(body, offset);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const formats: number[] = [];
  const formatCount = view.getInt16(offset, false);
  offset += 2;
  for (let index = 0; index < formatCount; index++, offset += 2)
    formats.push(view.getInt16(offset, false));
  const count = view.getInt16(offset, false);
  offset += 2;
  const values: Array<Uint8Array | null> = [];
  for (let index = 0; index < count; index++) {
    const length = view.getInt32(offset, false);
    offset += 4;
    if (length < 0) values.push(null);
    else {
      values.push(body.slice(offset, offset + length));
      offset += length;
    }
  }
  return { formats, values };
}
function parseBindValues(body: Uint8Array): string[] {
  let [, offset] = readCString(body, 0);
  [, offset] = readCString(body, offset);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const formatCount = view.getInt16(offset, false);
  offset += 2 + formatCount * 2;
  const count = view.getInt16(offset, false);
  offset += 2;
  const values: string[] = [];
  for (let index = 0; index < count; index++) {
    const length = view.getInt32(offset, false);
    offset += 4;
    if (length < 0) values.push('NULL');
    else {
      values.push(dec.decode(body.subarray(offset, offset + length)));
      offset += length;
    }
  }
  return values;
}
async function writeBackend(writer: any, ...messages: Uint8Array[]): Promise<void> {
  for (const message of messages) await writer.write(message);
  await writer.flush();
}
async function withFakePostgres(
  t: any,
  handler: (url: string) => Promise<void>,
  response: {
    host?: string;
    value?: string;
    typeOid?: number;
    command?: string;
    simpleQueries?: string[];
    copyIn?: string[];
    copyOut?: string[];
    parseQueries?: string[];
    bindValues?: string[][];
    bindMessages?: BindMessage[];
    failQuery?: RegExp;
    // Sends a FATAL 57P01 (admin shutdown) and closes without ReadyForQuery.
    fatalQuery?: RegExp;
    // Sends an ordinary ERROR, then closes without ReadyForQuery.
    errorThenCloseQuery?: RegExp;
    // Closes the socket without replying.
    closeQuery?: RegExp;
    // Sends a FATAL error but keeps the socket open until the client leaves.
    fatalOpenQuery?: RegExp;
    // Answers COMMIT with the ROLLBACK tag, as for an aborted transaction.
    rollbackOnCommit?: boolean;
    // Number of client connections to serve in turn (default 1).
    connections?: number;
  } = {},
): Promise<void> {
  const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
  const done = (async () => {
    for (let index = 0; index < (response.connections ?? 1); index++) {
      const sock = await server.accept();
      if (!sock) return;
      await serve(sock);
    }
  })();
  async function serve(sock: any): Promise<void> {
    const [reader, writer] = sock.split();
    const params = await readStartup(reader);
    t.equal(params.user, 'ada', 'startup user passed through');
    t.equal(params.database, 'app', 'startup database passed through');
    await writeBackend(
      writer,
      backend('R', i32(0)),
      backend('K', concat([i32(99), new Uint8Array([1, 2, 3, 4])])),
      backend('S', concat([cstring('server_version'), cstring('18.0')])),
      backend('Z', enc.encode('I')),
    );
    let status = 'I';
    while (true) {
      const tags: string[] = [];
      let simpleQuery = '';
      let parsed = '';
      while (!tags.includes('S') && !tags.includes('X') && !tags.includes('Q')) {
        const message = await readClientMessage(reader);
        tags.push(message.tag);
        if (message.tag === 'Q') simpleQuery = queryText(message.body);
        else if (message.tag === 'P') {
          parsed = parseQueryBody(message.body);
          response.parseQueries?.push(parsed);
        } else if (message.tag === 'B') {
          response.bindValues?.push(parseBindValues(message.body));
          response.bindMessages?.push(parseBindMessage(message.body));
        }
      }
      if (tags.includes('X')) break;
      const text = tags.includes('Q') ? simpleQuery : parsed;
      if (response.fatalQuery?.test(text)) {
        await writeBackend(
          writer,
          errorResponse('57P01', 'terminating connection due to administrator command', 'FATAL'),
        );
        break;
      }
      if (response.errorThenCloseQuery?.test(text)) {
        await writeBackend(writer, errorResponse('22012', 'division by zero'));
        break;
      }
      if (response.closeQuery?.test(text)) break;
      if (response.fatalOpenQuery?.test(text)) {
        await writeBackend(writer, errorResponse('57P01', 'shutting down', 'FATAL'));
        // A FATAL session never becomes ready; wait for the client to go.
        try {
          await readClientMessage(reader);
        } catch {}
        break;
      }
      const failing = response.failQuery?.test(text);
      if (failing) {
        // A real server reports the error, skips to Sync, then is ready again.
        await writeBackend(
          writer,
          errorResponse('22012', 'division by zero'),
          backend('Z', enc.encode('I')),
        );
        continue;
      }
      if (tags.includes('Q')) {
        response.simpleQueries?.push(simpleQuery);
        if (/^BEGIN\b/i.test(simpleQuery)) status = 'T';
        else if (/^(COMMIT|ROLLBACK)\b/i.test(simpleQuery)) status = 'I';
        if (/COPY\b/i.test(simpleQuery) && /FROM\s+STDIN/i.test(simpleQuery)) {
          await writeBackend(writer, backend('G', new Uint8Array([0, 0, 0])));
          while (true) {
            const message = await readClientMessage(reader);
            if (message.tag === 'd') response.copyIn?.push(dec.decode(message.body));
            if (message.tag === 'c') break;
            if (message.tag === 'f') throw new Error(queryText(message.body));
          }
        } else if (/COPY\b/i.test(simpleQuery) && /TO\s+STDOUT/i.test(simpleQuery)) {
          await writeBackend(
            writer,
            backend('H', new Uint8Array([0, 0, 0])),
            ...(response.copyOut ?? []).map((chunk) => backend('d', enc.encode(chunk))),
            backend('c'),
          );
        }
        const tag =
          response.rollbackOnCommit && /^COMMIT\b/i.test(simpleQuery)
            ? 'ROLLBACK'
            : (response.command ?? 'SELECT 1');
        await writeBackend(writer, backend('C', cstring(tag)), backend('Z', enc.encode(status)));
        continue;
      }
      await writeBackend(
        writer,
        backend('1'),
        backend('2'),
        rowDescription('value', response.typeOid ?? 23),
        ...(response.value !== undefined ? [dataRow(response.value)] : []),
        backend('C', cstring(response.command ?? 'SELECT 1')),
        backend('Z', enc.encode('I')),
      );
    }
    sock.close();
  }
  let handlerError: unknown;
  try {
    const address = server.address as { port: number };
    await Promise.race([
      handler(`postgres://ada@${response.host ?? '127.0.0.1'}:${address.port}/app?sslmode=disable`),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('postgres fake test timed out')), 3000),
      ),
    ]);
  } catch (err) {
    handlerError = err;
  } finally {
    server.close();
    if (handlerError) {
      done.catch(() => {});
    } else {
      await Promise.race([
        done,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('postgres fake server timed out')), 3000),
        ),
      ]);
    }
  }
  if (handlerError) throw handlerError;
}
describe('fino:database/postgres client', () => {
  it('reports inTransaction from the ReadyForQuery status', async (t) => {
    await withFakePostgres(t, async (url) => {
      await using db = await PostgresDatabase.open(url);
      t.equal(db.inTransaction, false, 'idle after startup');
      await db.transaction(async () => {
        t.equal(db.inTransaction, true, 'inside BEGIN');
      });
      t.equal(db.inTransaction, false, 'idle after COMMIT');
    });
  });
  it('stays in sync after a server error on the extended and simple protocols', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        await t.rejects(() => db.prepare('SELECT 1/0').get(), /division by zero/);
        const row = await db.prepare('SELECT $1::int AS value').get(1);
        t.equal(row?.value, 7, 'the next query gets its own result, not leftovers');
        await t.rejects(() => db.exec('SELECT 1/0'), /division by zero/);
        t.equal((await db.prepare('SELECT 2').get())?.value, 7, 'simple-protocol error drained');
        try {
          await db.exec('SELECT 1/0');
        } catch (err) {
          t.ok(err instanceof PostgresError, 'server errors are PostgresError');
          t.equal((err as PostgresError).code, '22012', 'SQLSTATE is exposed');
        }
      },
      { value: '7', failQuery: /1\/0/ },
    );
  });
  it('opens through the concrete client and executes an extended query', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        t.equal(db.parameters.get('server_version'), '18.0');
        let stmtRef: ReturnType<PostgresDatabase['prepare']>;
        {
          using stmt = db.prepare('SELECT $1::int AS value');
          stmtRef = stmt;
          const row = await stmt.get(42);
          t.equal(row!.value, 7);
          t.equal(stmt.finalized, false);
        }
        t.equal(stmtRef.finalized, true, 'using disposal marks PostgresStatement finalized');
      },
      { value: '7' },
    );
  });
  it('opens through the generic facade', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await Database.open(url);
        t.equal(db.driver, 'postgres');
        const row = await db.prepare('SELECT $1::int AS value').get(42);
        t.equal(row!.value, 9);
      },
      { value: '9' },
    );
  });
  it('normalizes SQLite-style placeholders through the generic Postgres facade', async (t) => {
    const parseQueries: string[] = [];
    const bindValues: string[][] = [];
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await Database.open(url);
        await db.prepare('SELECT ?::int AS value, :name AS name').get(12, { name: 'Ada' });
      },
      { value: '12', parseQueries, bindValues },
    );
    t.equal(parseQueries.at(-1), 'SELECT $1::int AS value, $2 AS name');
    t.deepEqual(bindValues.at(-1), ['12', 'Ada']);
  });
  it('leaves placeholders inside strings, comments, and dollar quotes untouched', async (t) => {
    const parseQueries: string[] = [];
    const bindValues: string[][] = [];
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await Database.open(url);
        await db
          .prepare(
            "SELECT ? AS value, 'why? :no' AS s, E'it\\'s ?' AS e, \"col?\" -- what? :x\n/* ? */ FROM t WHERE x = $$?$$ AND y = :name",
          )
          .get(12, { name: 'Ada' });
      },
      { value: '12', parseQueries, bindValues },
    );
    t.equal(
      parseQueries.at(-1),
      "SELECT $1 AS value, 'why? :no' AS s, E'it\\'s ?' AS e, \"col?\" -- what? :x\n/* ? */ FROM t WHERE x = $$?$$ AND y = $2",
    );
    t.deepEqual(bindValues.at(-1), ['12', 'Ada']);
  });
  it('binds Uint8Array parameters in binary format and decodes bytea results', async (t) => {
    const bindMessages: BindMessage[] = [];
    const bytes = new Uint8Array([0, 0x5c, 0x27, 0xff, 0x78]);
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const row = await db.prepare('SELECT $1::bytea AS value, $2 AS label').get(bytes, 'tag');
        t.ok(row!.value instanceof Uint8Array, 'bytea decodes to Uint8Array');
        t.deepEqual([...(row!.value as Uint8Array)], [0, 1, 0xff]);
        const plain = await db.prepare('SELECT $1::int AS value').get(1);
        t.ok(plain !== undefined);
      },
      { value: '\\x0001ff', typeOid: 17, bindMessages },
    );
    t.deepEqual(bindMessages[0]!.formats, [1, 0], 'bytes binary, text param text');
    t.deepEqual([...bindMessages[0]!.values[0]!], [...bytes], 'raw bytes sent verbatim');
    t.deepEqual(bindMessages[1]!.formats, [], 'text-only binds send no format codes');
  });
  it('returns json and jsonb columns as their JSON text', async (t) => {
    for (const typeOid of [114, 3802]) {
      await withFakePostgres(
        t,
        async (url) => {
          await using db = await PostgresDatabase.open(url);
          const row = await db.prepare('SELECT $1 AS value').get('x');
          t.equal(row!.value, '{"a":[1,2]}');
        },
        { value: '{"a":[1,2]}', typeOid },
      );
    }
  });
  it('describes result columns with Parse/Describe/Sync and no Bind or Execute', async (t) => {
    const parseQueries: string[] = [];
    const bindValues: string[][] = [];
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await Database.open(url);
        const columns = await db.prepare('SELECT now() AS value').columns();
        t.deepEqual(columns, [
          { name: 'value', declaredType: null, typeOid: 1184, typeModifier: -1 },
        ]);
      },
      { typeOid: 1184, parseQueries, bindValues },
    );
    t.deepEqual(parseQueries, ['SELECT now() AS value']);
    t.deepEqual(bindValues, [], 'describing binds nothing');
  });
  it('builds typed Arrow columns from RowDescription type OIDs', async (t) => {
    const cases: [number, string, string, unknown][] = [
      [20, '9007199254740993', 'int', 9007199254740993n],
      [16, 't', 'bool', true],
      [701, '1.5', 'float', 1.5],
      [1082, '2026-01-02', 'date', 20_455],
      [1083, '01:02:03.5', 'time', 3_723_500_000n],
      [1184, '2026-01-02 03:04:05.25+01', 'timestamp', 1_767_319_445_250_000n],
      [1114, '2026-01-02 03:04:05', 'timestamp', 1_767_323_045_000_000n],
      [1700, '12.50', 'utf8', '12.50'],
      [1007, '{1,2}', 'utf8', '{1,2}'],
      [
        2950,
        '00000000-0000-0000-0000-000000000000',
        'utf8',
        '00000000-0000-0000-0000-000000000000',
      ],
    ];
    for (const [typeOid, value, kind, expected] of cases) {
      await withFakePostgres(
        t,
        async (url) => {
          await using db = await Database.open(url);
          const table = await queryTable(db, 'SELECT value FROM t');
          t.equal(table.schema.fields[0]!.type.kind, kind, `oid ${typeOid}`);
          t.deepEqual(table.getChild('value')!.toArray(), [expected], `oid ${typeOid} value`);
        },
        { value, typeOid },
      );
    }
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await Database.open(url);
        await t.rejects(
          () => queryTable(db, 'SELECT value FROM t'),
          /column "value" row 0: "infinity" is PostgreSQL infinity, which has no Arrow date value/,
        );
      },
      { value: 'infinity', typeOid: 1082 },
    );
  });
  it('a concurrent close does not resolve before the in-flight close finishes', async (t) => {
    await withFakePostgres(t, async (url) => {
      const db = await PostgresDatabase.open(url);
      const order: string[] = [];
      const first = db.close().then(() => order.push('first'));
      const second = db.close().then(() => order.push('second'));
      await Promise.all([first, second]);
      t.deepEqual(order, ['first', 'second'], 'the second close waited for the first');
      await db.close();
      t.throws(() => db.prepare('SELECT 1'), /closed/);

      const pool = new PostgresPool(url, { max: 1 });
      const poolOrder: string[] = [];
      await Promise.all([
        pool.close().then(() => poolOrder.push('first')),
        pool.close().then(() => poolOrder.push('second')),
      ]);
      t.deepEqual(poolOrder, ['first', 'second'], 'pool closes share the first close');
    });
  });

  it('throws a FATAL error at once and fails later commands with it', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const err = await db
          .prepare('SELECT fatal')
          .get()
          .catch((e: unknown) => e);
        t.ok(err instanceof PostgresError, 'the FATAL ErrorResponse is thrown');
        t.equal((err as PostgresError).code, '57P01', 'SQLSTATE survives the closed socket');
        t.equal((err as PostgresError).severity, 'FATAL');
        t.equal(db.lost, err, 'the connection is marked lost');
        const later = await db.exec('SELECT 1').catch((e: unknown) => e);
        t.equal(later, err, 'later commands fail fast with the same error');
      },
      { fatalQuery: /fatal/ },
    );
  });
  it('surfaces a held server error when the socket closes before ReadyForQuery', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const err = await db.exec('SELECT 1/0').catch((e: unknown) => e);
        t.ok(err instanceof PostgresError, 'the held ErrorResponse wins over end-of-stream');
        t.equal((err as PostgresError).code, '22012');
      },
      { errorThenCloseQuery: /1\/0/ },
    );
  });
  it('reports a closed connection when the socket ends without an error', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        await t.rejects(() => db.prepare('SELECT 1').get(), /server closed the connection/);
        t.ok(db.lost, 'the connection is marked lost');
      },
      { closeQuery: /SELECT 1/ },
    );
  });
  it('throws FATAL at once even while the server keeps the socket open', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        const db = await PostgresDatabase.open(url);
        const err = await db.exec('SELECT fatal').catch((e: unknown) => e);
        t.equal(
          (err as PostgresError).code,
          '57P01',
          'no wait for a ReadyForQuery that never comes',
        );
        t.equal(db.lost, err);
        await db.close();
      },
      { fatalOpenQuery: /fatal/ },
    );
  });
  it('surfaces FATAL and end-of-stream during COPY FROM STDIN and marks the session lost', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const err = await db.copyFrom('COPY t FROM STDIN', ['1\n']).catch((e: unknown) => e);
        t.ok(err instanceof PostgresError, 'the FATAL keeps its type');
        t.equal((err as PostgresError).code, '57P01');
        t.equal(db.lost, err, 'the session is lost');
      },
      { fatalQuery: /COPY/ },
    );
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        await t.rejects(
          () => db.copyFrom('COPY t FROM STDIN', ['1\n']),
          /server closed the connection/,
        );
        t.ok(db.lost, 'end-of-stream marks the session lost');
      },
      { closeQuery: /COPY/ },
    );
  });
  it('rejects transaction() when the server turns COMMIT into ROLLBACK', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const err = await db.transaction(async () => 'done').catch((e: unknown) => e);
        t.ok(err instanceof PostgresError, 'a rolled-back commit is an error');
        t.equal((err as PostgresError).code, '25P02');
      },
      { rollbackOnCommit: true },
    );
  });
  it('discards lost pooled connections instead of reusing them', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        const pool = new PostgresPool(url, { max: 1 });
        await t.rejects(() => pool.run((db) => db.exec('SELECT fatal')), /administrator/);
        const row = await pool.run((db) => db.prepare('SELECT 1 AS value').get());
        t.equal(row!.value, 5, 'a fresh connection replaced the lost one');
        await pool.close();
      },
      { value: '5', fatalQuery: /fatal/, connections: 2 },
    );
  });
  it('hands a waiter a fresh connection when a lost one is released', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        const pool = new PostgresPool(url, { max: 1 });
        const db = await pool.connect();
        const waiting = pool.run((next) => next.prepare('SELECT 1 AS value').get());
        await t.rejects(() => db.exec('SELECT fatal'), /administrator/);
        pool.release(db);
        t.equal((await waiting)!.value, 5, 'the waiter got a working connection');
        await pool.close();
      },
      { value: '5', fatalQuery: /fatal/, connections: 2 },
    );
  });
  it('reuses and closes idle pooled connections', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        const pool = new PostgresPool(url, { max: 1 });
        const row = await pool.run((db) => db.prepare('SELECT 1 AS value').get());
        t.equal(row!.value, 5);
        await pool.close();
      },
      { value: '5' },
    );
  });
  it('resolves hostnames before connecting sockets', async (t) => {
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const row = await db.prepare('SELECT $1::int AS value').get(42);
        t.equal(row!.value, 11);
      },
      { host: 'localhost', value: '11' },
    );
  });
  it('quotes LISTEN and NOTIFY channel names and payloads', async (t) => {
    const simpleQueries: string[] = [];
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        await db.listen('with "quotes"');
        await db.notify('with "quotes"', "payload 'quoted'");
      },
      { simpleQueries },
    );
    t.deepEqual(simpleQueries, [
      'LISTEN "with ""quotes"""',
      'NOTIFY "with ""quotes""", \'payload \'\'quoted\'\'\'',
    ]);
  });
  it('streams COPY FROM STDIN chunks and collects COPY TO STDOUT chunks', async (t) => {
    const simpleQueries: string[] = [];
    const copyIn: string[] = [];
    await withFakePostgres(
      t,
      async (url) => {
        await using db = await PostgresDatabase.open(url);
        const result = await db.copyFrom('COPY t FROM STDIN', ['a\t1\n', enc.encode('b\t2\n')]);
        const chunks = await db.copyTo('COPY t TO STDOUT');
        t.equal(result.command, 'COPY 2');
        t.deepEqual(
          chunks.map((chunk) => dec.decode(chunk)),
          ['x\t3\n', 'y\t4\n'],
        );
      },
      { command: 'COPY 2', simpleQueries, copyIn, copyOut: ['x\t3\n', 'y\t4\n'] },
    );
    t.deepEqual(simpleQueries, ['COPY t FROM STDIN', 'COPY t TO STDOUT']);
    t.deepEqual(copyIn, ['a\t1\n', 'b\t2\n']);
  });
  it('queues pool waiters when max connections are checked out', async (t) => {
    await withFakePostgres(t, async (url) => {
      const pool = new PostgresPool(url, { max: 1 });
      const db = await pool.connect();
      let resolved = false;
      const next = pool.connect().then((nextDb) => {
        resolved = true;
        return nextDb;
      });
      await Promise.resolve();
      t.equal(resolved, false);
      pool.release(db);
      const db2 = await next;
      t.equal(db2, db);
      pool.release(db2);
      await pool.close();
    });
  });
  it('reports a connection error (not TypeError) on EOF during SSL negotiation and closes socket on connect failure', async (t) => {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    let clientClosedAfterAuthFailure = false;
    const served = (async () => {
      // Connection 1: immediately close on SSLRequest (EOF during SSL negotiation).
      const sock1 = await server.accept();
      if (sock1) {
        const [reader] = sock1.split();
        await reader.readExactly(8);
        sock1.close();
      }
      // Connection 2: accept startup, return authentication ErrorResponse, and
      // confirm the client closes its socket rather than leaking it.
      const sock2 = await server.accept();
      if (sock2) {
        const [reader, writer] = sock2.split();
        await readStartup(reader);
        await writeBackend(writer, errorResponse('28P01', 'password authentication failed'));
        const eof = await reader.readExactly(1);
        clientClosedAfterAuthFailure = eof === null;
        sock2.close();
      }
    })();
    try {
      const addr = server.address as { port: number };
      const sslErr = await PostgresDatabase.open(
        `postgres://ada@127.0.0.1:${addr.port}/app?sslmode=prefer`,
      ).catch((err: unknown) => err);
      t.ok(sslErr instanceof Error, 'SSL negotiation EOF rejects with Error');
      t.equal(sslErr instanceof TypeError, false, 'does not throw TypeError on null byte');
      t.match((sslErr as Error).message, /connection closed during SSL negotiation/i);

      const authErr = await PostgresDatabase.open(
        `postgres://ada@127.0.0.1:${addr.port}/app?sslmode=disable`,
      ).catch((err: unknown) => err);
      t.ok(authErr instanceof PostgresError, 'auth failure throws PostgresError');
      await served;
      t.equal(clientClosedAfterAuthFailure, true, 'client closed socket after auth failure');
    } finally {
      server.close();
    }
  });
  it('connects to bracketed IPv6 URLs', async (t) => {
    let server: ReturnType<typeof Socket.listen>;
    try {
      server = Socket.listen({ family: 'ipv6', ip: '::1', port: 0 });
    } catch {
      return;
    }
    const served = (async () => {
      const sock = await server.accept();
      if (!sock) return;
      try {
        const [reader, writer] = sock.split();
        await readStartup(reader);
        await writeBackend(
          writer,
          backend('R', i32(0) as Uint8Array<ArrayBuffer>),
          backend('K', concat([i32(42), new Uint8Array([1, 2, 3, 4])]) as Uint8Array<ArrayBuffer>),
          backend('Z', enc.encode('I') as Uint8Array<ArrayBuffer>),
        );
        while (true) {
          const msg = await readClientMessage(reader);
          if (msg.tag === 'X') break;
          if (msg.tag === 'Q') {
            await writeBackend(
              writer,
              backend('C', cstring('SELECT 1') as Uint8Array<ArrayBuffer>),
              backend('Z', enc.encode('I') as Uint8Array<ArrayBuffer>),
            );
          }
        }
      } finally {
        sock.close();
      }
    })();
    try {
      const addr = server.address as { port: number };
      await using db = await PostgresDatabase.open(
        `postgres://ada@[::1]:${addr.port}/app?sslmode=disable`,
      );
      await db.exec('SELECT 1');
      t.equal(db.driver, 'postgres', 'connected over IPv6 URL');
    } finally {
      server.close();
      await served;
    }
  });
  it('promotes reused PostgresStatement to named prepared statement, skips Parse+Describe, and closes on finalize()', async (t) => {
    const server = Socket.listen({ family: 'ipv4', ip: '127.0.0.1', port: 0 });
    const rounds: string[][] = [];
    const closedStatements: string[] = [];
    const served = (async () => {
      const sock = await server.accept();
      if (!sock) return;
      try {
        const [reader, writer] = sock.split();
        await readStartup(reader);
        await writeBackend(
          writer,
          backend('R', i32(0) as Uint8Array<ArrayBuffer>),
          backend('K', concat([i32(42), new Uint8Array([1, 2, 3, 4])]) as Uint8Array<ArrayBuffer>),
          backend('Z', enc.encode('I') as Uint8Array<ArrayBuffer>),
        );
        while (true) {
          const tags: string[] = [];
          let hasParse = false;
          let hasDescribe = false;
          let hasBind = false;
          let closeCount = 0;
          while (true) {
            const msg = await readClientMessage(reader);
            if (msg.tag === 'X') return;
            tags.push(msg.tag);
            if (msg.tag === 'P') hasParse = true;
            if (msg.tag === 'D') hasDescribe = true;
            if (msg.tag === 'B') hasBind = true;
            if (msg.tag === 'C') {
              closeCount++;
              const [stmtName] = readCString(msg.body, 1);
              closedStatements.push(stmtName);
            }
            if (msg.tag === 'S' || msg.tag === 'Q') break;
          }
          rounds.push(tags);
          if (tags.includes('Q')) {
            await writeBackend(
              writer,
              backend('C', cstring('SELECT 1') as Uint8Array<ArrayBuffer>),
              backend('Z', enc.encode('I') as Uint8Array<ArrayBuffer>),
            );
            continue;
          }
          const responses: Uint8Array[] = [];
          for (let i = 0; i < closeCount; i++) responses.push(backend('3'));
          if (hasParse) responses.push(backend('1'));
          if (hasBind) responses.push(backend('2'));
          if (hasDescribe) responses.push(rowDescription('value', 23));
          responses.push(
            dataRow('7'),
            backend('C', cstring('SELECT 1') as Uint8Array<ArrayBuffer>),
            backend('Z', enc.encode('I') as Uint8Array<ArrayBuffer>),
          );
          await writeBackend(writer, ...(responses as Uint8Array<ArrayBuffer>[]));
        }
      } finally {
        sock.close();
      }
    })();
    try {
      const addr = server.address as { port: number };
      await using db = await PostgresDatabase.open(
        `postgres://ada@127.0.0.1:${addr.port}/app?sslmode=disable`,
      );
      const stmt = db.prepare('SELECT $1::int AS value');
      t.deepEqual(
        await stmt.get(7),
        { value: 7 },
        '1st run uses unnamed Parse+Bind+Describe+Execute',
      );
      t.deepEqual(await stmt.get(7), { value: 7 }, '2nd run promotes to named prepared statement');
      t.deepEqual(
        await stmt.get(7),
        { value: 7 },
        '3rd run reuses named statement without Parse/Describe',
      );
      stmt.finalize();
      // Next extended query piggybacks Close('S', stmtName)
      t.deepEqual(await db.prepare('SELECT 7 AS value').get(), { value: 7 });

      t.deepEqual(rounds[0], ['P', 'B', 'D', 'E', 'S'], '1st execution: P B D E S');
      t.deepEqual(rounds[1], ['P', 'B', 'D', 'E', 'S'], '2nd execution promotes: P B D E S');
      t.deepEqual(rounds[2], ['B', 'E', 'S'], '3rd execution skips Parse+Describe: B E S');
      t.equal(rounds[3]![0], 'C', 'finalize() piggybacked Close onto next pipeline');
      t.equal(closedStatements.length, 1, 'exactly one named statement closed');
      t.match(closedStatements[0]!, /^__fino_s_\d+$/, 'closed statement has generated name');
    } finally {
      server.close();
      await served;
    }
  });
});

describe('fino:database/postgres live server', { skip: !env.FINO_TEST_POSTGRES_URL }, () => {
  it('recovers from server errors on a real connection', async (t) => {
    await using db = await PostgresDatabase.open(env.FINO_TEST_POSTGRES_URL!);
    await t.rejects(() => db.prepare('SELECT 1/0 AS one').get(), /division by zero/);
    t.deepEqual(await db.prepare('SELECT 2 AS two').all(), [{ two: 2 }]);
    t.deepEqual(await db.prepare('SELECT 3 AS three').all(), [{ three: 3 }]);
    await t.rejects(() => db.exec('SELECT 1/0'), /division by zero/);
    t.deepEqual(await db.prepare('SELECT 4 AS four').all(), [{ four: 4 }]);
    await db.exec('CREATE TEMP TABLE copy_target (v int)');
    await t.rejects(
      () =>
        db.copyFrom(
          'COPY copy_target FROM STDIN',
          (async function* () {
            yield '1\n';
            throw new Error('source broke');
          })(),
        ),
      /source broke/,
    );
    t.deepEqual(await db.prepare('SELECT 5 AS five').all(), [{ five: 5 }], 'after CopyFail');
    await t.rejects(() => db.copyTo('COPY missing_table TO STDOUT'), /missing_table/);
    t.deepEqual(await db.prepare('SELECT 6 AS six').all(), [{ six: 6 }], 'after copy error');
  });
  it('reports a transaction whose COMMIT rolled back, with the failure as cause', async (t) => {
    await using db = await PostgresDatabase.open(env.FINO_TEST_POSTGRES_URL!);
    await db.exec('CREATE TEMP TABLE aborted_commit (v int)');
    const err = await db
      .transaction(async () => {
        await db.exec('INSERT INTO aborted_commit VALUES (1)');
        try {
          await db.exec('SELECT * FROM no_such_table');
        } catch {}
      })
      .catch((e: unknown) => e);
    t.ok(err instanceof PostgresError, 'the transaction rejects');
    t.equal((err as PostgresError).code, '25P02');
    t.match(
      String(((err as Error).cause as Error)?.message),
      /no_such_table/,
      'cause is the failure',
    );
    t.deepEqual(await db.prepare('SELECT count(*)::int AS n FROM aborted_commit').all(), [
      { n: 0 },
    ]);
    t.equal(db.inTransaction, false);
    await db.transaction(() => db.exec('INSERT INTO aborted_commit VALUES (2)'));
    t.deepEqual(await db.prepare('SELECT count(*)::int AS n FROM aborted_commit').all(), [
      { n: 1 },
    ]);
  });
});
