---
weight: 37
---
# Isolated Agents

Run an agent's loop in its own Realm when it should not share the parent's
globals, module graph, or capabilities — sub-agents working on untrusted
input, agents built from third-party code, or any child that should see only
the modules you grant.

## Concept Map

- `RealmAgent` (`fino:ai/realm-agent`) is a `SteppableAgent`. Durable sessions
  and `SubagentPool` drive it exactly like an in-process `Agent`.
- The child entry module default-exports `serveAgent(factory)`. The factory
  builds the agent inside the child Realm.
- The parent keeps all durable state: history, checkpoints, approvals, and
  resume tokens. The child holds only the agent definition.
- `overrides` narrows the child's imports. Rules compose with the parent's
  own map, so a child can never regain a module its parent was denied.
- *Host tools* run in the parent. The child sees proxies with the same name,
  description, schema, and approval policy. Host tools see the parent run's
  `runId`. The parent does not trust the child: host tools run only during a
  step it is driving, and a gated host tool runs only for the call a human
  approved, with the approved arguments.
- Agent events stream to the session's `onEvent` as they happen. Cancelling
  the session aborts the child's step.
- The Realm starts with the first session and stops when the last one closes.
  A suspended run holds no isolate: approving it later starts a fresh Realm.

## Child Entry

```ts no_run
// child.ts
import { agent } from 'fino:ai/agent';
import { anthropic } from 'fino:ai/model';
import { serveAgent } from 'fino:ai/realm-agent';

export default serveAgent((input: { task: string }, { tools }) =>
  agent({
    model: anthropic(),
    instructions: `Task: ${input.task}`,
    tools,
  }),
);
```

## Driving It

```ts no_run
import { RealmAgent } from 'fino:ai/realm-agent';
import { session } from 'fino:ai/session';
import { ImportMap } from 'fino:realm';
import { sqliteStore } from 'fino:store';

const store = await sqliteStore({ path: '.fino/sessions.db' });
await using child = new RealmAgent({
  entry: new URL('./child.ts', import.meta.url).pathname,
  input: { task: 'Summarize the report.' },
  overrides: ImportMap.deny([{ pattern: 'fino:ai/*', directive: 'inherit' }]),
});
const result = await session({ store, agent: child }).start('Begin.');
```

## Sub-agents

Give `SubagentPool.open()` a `realm` option instead of `buildAgent`, and every
child runs in its own Realm. The factory receives `{ id, spec }` as its input
and the `subagent_complete` proxy in `ctx.tools`. Completion reports are still
recorded by the parent pool.

```ts no_run
import { SubagentPool } from 'fino:ai/subagents';

const pool = await SubagentPool.open({
  id: 'parent-thread',
  store,
  realm: {
    entry: new URL('./child.ts', import.meta.url).pathname,
    overrides: ImportMap.deny([{ pattern: 'fino:ai/*', directive: 'inherit' }]),
  },
});
```

## Boundaries

Inputs, tool arguments and results, events, and suspension payloads cross the
Realm boundary, so they must be serializable by the Realm transport. Pass
`process: true` to run the child in a separate OS process. Each step sends
only the history the child does not already hold, and the child returns only
the revisions the step added.
