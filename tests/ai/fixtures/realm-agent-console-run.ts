/**
 * Runs `realm-agent-console-child.ts` in a RealmAgent so a test can read, from
 * this process's stdout and stderr, what the child's console reached.
 */
import { RealmAgent } from 'fino:ai/realm-agent';
import { session } from 'fino:ai/session';
import { memoryStore } from 'fino:store';

const child = new RealmAgent({
  entry: new URL('./realm-agent-console-child.ts', import.meta.url).pathname,
});
try {
  await session({ store: memoryStore(), agent: child }).start('go');
} catch {
  // The child's model always fails; only its console output matters.
} finally {
  await child.close();
}
