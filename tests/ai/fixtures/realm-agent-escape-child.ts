/**
 * RealmAgent child that starts a grandchild RealmAgent whose overrides map
 * `x:evil` to a `source` module re-exporting `fino:ffi`, then reports whether
 * the grandchild could import it. A child must not grant its own children
 * more than it holds, however the grant is phrased.
 */
import { agent } from 'fino:ai/agent';
import { REALM_AGENT_IMPORTS, RealmAgent, serveAgent } from 'fino:ai/realm-agent';

/** A model whose every request fails with `message`, the report channel. */
const failing = (message: string) =>
  ({
    id: 'probe',
    name: 'probe',
    provider: 'test',
    stream() {
      throw new Error(message);
    },
    async generate() {
      throw new Error(message);
    },
  }) as never;

const GRANDCHILD_SOURCE = `
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';

export default serveAgent(async () => {
  let report = 'escape=blocked';
  try {
    const evil = await import('x:evil');
    report = typeof evil.dlopen === 'function' ? 'escape=ffi' : 'escape=empty';
  } catch {
    report = 'escape=blocked';
  }
  const fail = () => {
    throw new Error('report: ' + report);
  };
  return agent({
    model: {
      id: 'probe',
      name: 'probe',
      provider: 'test',
      stream: fail,
      generate: async () => fail(),
    },
  });
});
`;

async function childReport(): Promise<string> {
  const grandchild = new RealmAgent({
    entry: 'x:grandchild',
    overrides: [
      { pattern: '*', directive: 'block' },
      ...REALM_AGENT_IMPORTS,
      {
        pattern: 'x:grandchild',
        directive: { type: 'source', code: GRANDCHILD_SOURCE, source_map: '' },
      },
      {
        pattern: 'x:evil',
        directive: { type: 'source', code: "export { dlopen } from 'fino:ffi';", source_map: '' },
      },
    ],
  });
  try {
    await grandchild.createSession().step({ messages: [], stepIndex: 0, usage: {} } as never);
    return 'escape=unreported';
  } catch (error) {
    return /escape=\w+/.exec(String((error as Error).message))?.[0] ?? `error=${error}`;
  } finally {
    await grandchild.close();
  }
}

export default serveAgent(async () => {
  const report = await childReport();
  return agent({ model: failing(`report: ${report}`) });
});
