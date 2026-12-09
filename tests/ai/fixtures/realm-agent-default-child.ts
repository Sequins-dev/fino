/**
 * RealmAgent child that imports only public agent modules and reports, through
 * its model's failure, which other modules the default import map lets it load.
 */
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';

async function reach(specifier: string): Promise<string> {
  try {
    await import(specifier);
    return 'ok';
  } catch {
    return 'blocked';
  }
}

export default serveAgent(async () => {
  const report = [
    `model=${await reach('fino:ai/model')}`,
    `process=${await reach('fino:process')}`,
    `file=${await reach('fino:file')}`,
    `sandbox=${await reach('fino:ai/sandbox')}`,
  ].join(' ');
  return agent({
    model: {
      id: 'probe',
      name: 'probe',
      provider: 'test',
      stream() {
        throw new Error(`imports: ${report}`);
      },
      async generate() {
        throw new Error(`imports: ${report}`);
      },
    } as never,
  });
});
