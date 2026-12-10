import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { Sandbox, SandboxDeniedError, type SandboxAuditEvent } from 'fino:realm/sandbox';
import {
  AISandbox,
  Sandbox as AliasedSandbox,
  SandboxDeniedError as AliasedDeniedError,
} from 'fino:ai/sandbox';

describe('fino:realm/sandbox — public surface and fino:ai/sandbox compatibility', () => {
  it('exposes Sandbox from fino:realm/sandbox and aliases it in fino:ai/sandbox', (t) => {
    t.equal(typeof Sandbox, 'function');
    t.equal(typeof SandboxDeniedError, 'function');
    t.equal(AISandbox, Sandbox, 'AISandbox is the exact Sandbox class');
    t.equal(AliasedSandbox, Sandbox, 'Sandbox re-export matches');
    t.equal(AliasedDeniedError, SandboxDeniedError, 'SandboxDeniedError re-export matches');
  });

  it('grants capabilities through fino:realm/sandbox/capabilities and publishes audit events on both topics', async (t) => {
    const realmEvents: SandboxAuditEvent[] = [];
    const legacyEvents: SandboxAuditEvent[] = [];
    const realmSub = topic<SandboxAuditEvent>('fino:realm/sandbox').subscribe((e) =>
      realmEvents.push(e),
    );
    const legacySub = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((e) =>
      legacyEvents.push(e),
    );
    try {
      await using sandbox = new Sandbox(
        `
        import { environment, secret } from 'fino:realm/sandbox/capabilities';
        export default async () => ({
          mode: await environment('MODE'),
          key: await secret('TOKEN'),
        });
      `,
        {
          environment: { MODE: 'prod' },
          secrets: { TOKEN: 'super-secret-value' },
        },
      );
      const result = await sandbox.call();
      t.deepEqual(result, { mode: 'prod', key: 'super-secret-value' });
      t.ok(
        realmEvents.some((e) => e.capability === 'environment' && e.outcome === 'used'),
        'fino:realm/sandbox topic receives audit events',
      );
      t.ok(
        legacyEvents.some((e) => e.capability === 'secret' && e.outcome === 'used'),
        'fino:ai/sandbox topic mirrors audit events for existing subscribers',
      );
      t.notOk(
        JSON.stringify(realmEvents).includes('super-secret-value'),
        'secret values never appear in audit events',
      );
    } finally {
      realmSub.dispose();
      legacySub.dispose();
    }
  });

  it('continues accepting fino:ai/sandbox/capabilities imports inside Sandbox and AISandbox', async (t) => {
    await using sandbox = new AISandbox(
      `
      import { environment } from 'fino:ai/sandbox/capabilities';
      export default () => environment('GREETING');
    `,
      { environment: { GREETING: 'hello' } },
    );
    t.equal(await sandbox.call(), 'hello');
  });

  it('enforces deny-by-default capabilities, single-use execution, and termination', async (t) => {
    const denied = new Sandbox(
      `
      import { environment } from 'fino:realm/sandbox/capabilities';
      export default () => environment('UNGRANTED');
    `,
    );
    try {
      await t.rejects(() => denied.call(), /not granted/i);
      await t.rejects(() => denied.call(), /single-use/i);
    } finally {
      denied.terminate();
    }

    const stopped = new Sandbox(`export default () => 42;`);
    stopped.terminate();
    await t.rejects(() => stopped.call(), /terminated/i);
  });
});
