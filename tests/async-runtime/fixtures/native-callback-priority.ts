/**
 * Measure how many busy steps other realms run per native callback hop.
 *
 * Run with one reactor thread. Prints one JSON line.
 */
import { Realm } from 'fino:realm';
import type busySteps from './busy-steps-child.ts';
import type callbackSort from './callback-sort-child.ts';

const BUSY_REALMS = 6;
const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
const stats = new Int32Array(shared);
const busyEntry = new URL('./busy-steps-child.ts', import.meta.url).pathname;
const sortEntry = new URL('./callback-sort-child.ts', import.meta.url).pathname;
const busy = Array.from({ length: BUSY_REALMS }, () =>
  new Realm<typeof busySteps>({ entry: busyEntry }).call(shared),
);
// Every busy realm is stepping before the measurement starts.
while (Atomics.load(stats, 0) < BUSY_REALMS * 4) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const sorter = new Realm<typeof callbackSort>({ entry: sortEntry });
const result = await sorter.call(shared);
Atomics.store(stats, 1, 1);
await Promise.all(busy);
console.log(JSON.stringify({ busyRealms: BUSY_REALMS, ...result }));
