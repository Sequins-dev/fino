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
- Children start from deny-all imports. By default they may import only
  `REALM_AGENT_IMPORTS`, the `fino:ai` modules needed to build and serve an
  agent, plus `fino:validate`. `overrides` grants more. Rules compose with
  the parent's own map, so a child can never regain a module its parent was
  denied.
- The model comes from the parent. `fino:ai/model` is not granted by
  default, because its providers carry network, disk, native-library, and
  credential access, and builtins import past a child's rules. Pass `model`
  to `RealmAgent` and use `ctx.model` in the factory. Every request runs in
  the parent, and the child's `providerOptions` are dropped.
- *Host tools* run in the parent. The child sees proxies with the same name,
  description, schema, and approval policy. Host tools see the parent run's
  `runId`. The parent does not trust the child: host tools run only during a
  step it is driving, and a gated host tool runs only for the call a human
  approved, with the approved arguments. Approval prompts for host tools
  carry the parent's risk label, side-effect flag, and description.
- The parent checks every state the child returns. A step may only append
  turns to the history head it was given. An added user or system message
  must be one the parent sent, apart from tool results, and an existing
  entry id must keep its content. Step indexes
  advance by at most one per step. Usage and cost may only grow, so a child
  cannot reset the budgets the session enforces.
- Every step is bounded by `stepTimeoutMs` (default ten minutes). On a
  timeout or a cancelled session, the child is asked to stop. A child that
  has not stopped within `cancelGraceMs` (default one second) is terminated,
  together with any other session the same `RealmAgent` hosts.
- Agent events stream to the session's `onEvent` as they happen. Cancelling
  the session aborts the child's step.
- The Realm starts with the first session and stops when the last one closes.
  A suspended run holds no isolate: approving it later starts a fresh Realm.

## Child Entry

```ts no_run
// child.ts
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';

export default serveAgent((input: { task: string }, { tools, model }) =>
  agent({
    model: model!,
    instructions: `Task: ${input.task}`,
    tools,
  }),
);
```

## Driving It

```ts no_run
import { anthropic } from 'fino:ai/model';
import { REALM_AGENT_IMPORTS, RealmAgent } from 'fino:ai/realm-agent';
import { session } from 'fino:ai/session';
import { ImportMap } from 'fino:realm';
import { sqliteStore } from 'fino:store';

const store = await sqliteStore({ path: '.fino/sessions.db' });
await using child = new RealmAgent({
  entry: new URL('./child.ts', import.meta.url).pathname,
  input: { task: 'Summarize the report.' },
  model: anthropic(),
  // Grant one more module on top of the defaults.
  overrides: ImportMap.deny([...REALM_AGENT_IMPORTS, { pattern: 'fino:file', directive: 'inherit' }]),
});
const result = await session({ store, agent: child }).start('Begin.');
```

## Sub-agents

Give `SubagentPool.open()` a `realm` option instead of `buildAgent`, and every
child runs in its own Realm. The factory receives `{ id, spec }` as its input
and the `subagent_complete` proxy in `ctx.tools`. Completion reports are still
recorded by the parent pool.

```ts no_run
import { anthropic } from 'fino:ai/model';
import { SubagentPool } from 'fino:ai/subagents';

const pool = await SubagentPool.open({
  id: 'parent-thread',
  store,
  realm: {
    entry: new URL('./child.ts', import.meta.url).pathname,
    model: anthropic(),
    stepTimeoutMs: 120_000,
  },
});
```

## Migrating From Inherited Imports

Earlier versions gave a child every module its parent could import unless
`overrides` said otherwise. Children are now denied by default.

A child that built its own model, for example with `anthropic()` from
`fino:ai/model`, should take `ctx.model` instead, with the model passed as
`model` to `RealmAgent` (or `realm.model` to `SubagentPool`). Granting
`fino:ai/model` to the child also grants its providers' network, disk,
native-library, and credential access.

If a child imports more than `REALM_AGENT_IMPORTS`, for example a local
helper file or `fino:file`, list those imports explicitly:

```ts no_run
overrides: ImportMap.deny([
  ...REALM_AGENT_IMPORTS,
  { pattern: './helpers.ts', directive: 'inherit' },
]),
```

`ImportMap.inherit([])` restores the old behavior, but it hands the child
every capability the parent holds.

## Boundaries

Inputs, tool arguments and results, events, and suspension payloads cross the
Realm boundary, so they must be serializable by the Realm transport. Pass
`process: true` to run the child in a separate OS process. Each step sends
only the history the child does not already hold, and the child returns only
the revisions the step added.
