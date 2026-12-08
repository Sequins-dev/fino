/**
 * Exercise offloaded calls on a one-thread reactor. Prints one
 * `offload-result=<json>` line.
 *
 * Run through `fino test`, whose bootstrap lets these fixtures import the
 * private `offload()`, with `FINO_REACTOR_THREADS=1` and the SQLite database
 * path in `OFFLOAD_DB`.
 */
import { Realm } from 'fino:realm';
import { env } from 'fino:process';
import type releaser from './offload-releaser-child.ts';
import type sqliteThread from './offload-sqlite-thread-child.ts';
import type stuck from './offload-stuck-child.ts';
import type waiter from './offload-waiter-child.ts';

const entry = (name: string) => new URL(name, import.meta.url).pathname;
const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
const [waited, released] = await Promise.all([
  new Realm<typeof waiter>({ entry: entry('./offload-waiter-child.ts') }).call(shared),
  new Realm<typeof releaser>({ entry: entry('./offload-releaser-child.ts') }).call(shared),
]);
const threads = await new Realm<typeof sqliteThread>({
  entry: entry('./offload-sqlite-thread-child.ts'),
}).call(env.OFFLOAD_DB!);

// Force termination reaches a Realm whose offloaded call is blocked.
const stuckFlags = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
const stuckRealm = new Realm<typeof stuck>({ entry: entry('./offload-stuck-child.ts') });
const stuckCall = stuckRealm.call(stuckFlags).then(
  (value) => `resolved ${value}`,
  () => 'rejected',
);
while (Atomics.load(new Int32Array(stuckFlags), 0) === 0) {
  await new Promise((resolve) => setTimeout(resolve, 1));
}
const terminateStart = performance.now();
await stuckRealm.terminate({ force: true });
const terminated = { call: await stuckCall, ms: Math.round(performance.now() - terminateStart) };

console.log(`offload-result=${JSON.stringify({ waited, released, threads, terminated })}`);
