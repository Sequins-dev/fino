/**
 * Calls the synchronous Statement cleanup paths while an async operation on
 * the same file-backed connection is inside a JS VFS callback. Before they
 * waited for the connection queue, each one deadlocked the Realm thread.
 * Prints `ok` when every step completes.
 */
import { Database } from 'fino:database/sqlite';
import { argv } from 'fino:process';

const BULK_INSERT =
  'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100000) ' +
  'INSERT INTO bulk SELECT hex(randomblob(64)) FROM c';
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const db = await Database.open(argv[argv.length - 1]!);
await db.exec('CREATE TABLE bulk (v TEXT); CREATE TABLE small (v INTEGER)');
await db.exec('INSERT INTO small VALUES (1), (2), (3)');

// finalize() while a write is in flight.
const finalized = db.prepare('SELECT v FROM small');
await finalized.all();
let write = db.exec(BULK_INSERT);
await settle();
finalized.finalize();
await write;
console.log('finalize: done');

// Leaving iterate() early resets the statement while a write is in flight.
const iterated = db.prepare('SELECT v FROM small ORDER BY v');
for await (const _row of iterated.iterate()) {
  write = db.exec(BULK_INSERT);
  await settle();
  break;
}
await write;
iterated.finalize();
console.log('iterate: done');

await db.close();
console.log('ok');
