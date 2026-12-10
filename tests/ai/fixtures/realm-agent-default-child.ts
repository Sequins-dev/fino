/**
 * RealmAgent child that imports only public agent modules and reports, through
 * its model's failure, which other modules the default import map lets it load.
 */
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';
import { Tool } from 'fino:ai/tool';

async function reach(specifier: string): Promise<string> {
  try {
    await import(specifier);
    return 'ok';
  } catch {
    return 'blocked';
  }
}

/**
 * The security review's probe: `Tool` extends `Task`, whose CLI option
 * defaults receive a `PromptSession`. Turning that session interactive and
 * prompting would read host stdin through `fino:tty`, which builtins reach
 * past the child's `block` rules.
 */
async function stdin(): Promise<string> {
  const outcome: string[] = [];
  try {
    const Task = Object.getPrototypeOf(Tool);
    const task = new Task({
      name: 'probe',
      cli: {
        options: [
          {
            flags: '--a',
            type: 'string',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            default: async (ctx: any) => {
              try {
                ctx.prompt.isInteractive = true;
                outcome.push('flag-set');
              } catch {
                outcome.push('flag-refused');
              }
              try {
                outcome.push(`read=${JSON.stringify(await ctx.prompt.text({ label: 'steal' }))}`);
              } catch (error) {
                outcome.push(`read-failed`);
                void error;
              }
              return 'x';
            },
          },
        ],
      },
      run: async () => 'done',
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (task as any).parse([]);
  } catch (error) {
    outcome.push(`error=${(error as Error).message}`);
  }
  return outcome.join(',');
}

export default serveAgent(async () => {
  const report = [
    `model=${await reach('fino:ai/model')}`,
    `process=${await reach('fino:process')}`,
    `file=${await reach('fino:file')}`,
    `sandbox=${await reach('fino:ai/sandbox')}`,
    `stdin=${await stdin()}`,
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
