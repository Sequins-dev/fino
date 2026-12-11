/**
 * Security regression tests for Realm capability narrowing and control-plane
 * isolation:
 * - H3: Remote Realm capability narrowing & worker ceiling / bootstrapData validation
 * - M1: Child bootstrap ignores untrusted RealmOptions.data.cliOtel
 * - M2: Untrusted child cannot intercept/swallow control frames via globalThis.realmPort
 */
import { describe, it } from 'fino:test/test';
import { serveHttp } from 'fino:net/http/server';
import { cwd } from 'fino:process';
import { ImportMap, Realm } from 'fino:realm';
import { ClusterClient } from 'internal:cluster/client';
import type { ClusterMessage } from 'internal:cluster/protocol';
import {
  assertRulesWithinCeiling,
  mergeEffectiveWireRules,
  resolveWireDirective,
} from 'internal:realm/drivers/contract';
import { normaliseRules } from 'internal:realm/entry-authority';
import * as loop from 'internal:runtime/loop';

const fixturesRoot = `${cwd()}/tests/realm/fixtures`;

class MockWorkerTransport {
  readonly nodeId: string;
  readonly sent: Array<{ to: string; msg: ClusterMessage }> = [];
  #handlers: Array<(from: string, msg: ClusterMessage) => void> = [];

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  send(to: string, msg: ClusterMessage): void {
    this.sent.push({ to, msg });
  }

  broadcast(_msg: ClusterMessage): void {}

  on(handler: (from: string, msg: ClusterMessage) => void): void {
    this.#handlers.push(handler);
  }

  close(): void {}

  inject(from: string, msg: ClusterMessage): void {
    for (const h of this.#handlers) h(from, msg);
  }

  spawnAcks(): Array<Extract<ClusterMessage, { t: 'SPAWN_ACK' }>> {
    return this.sent
      .map((s) => s.msg)
      .filter((m): m is Extract<ClusterMessage, { t: 'SPAWN_ACK' }> => m.t === 'SPAWN_ACK');
  }
}

async function waitForAck(
  transport: MockWorkerTransport,
  spawnReqId: string,
  timeoutMs = 15_000,
): Promise<Extract<ClusterMessage, { t: 'SPAWN_ACK' }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ack = transport.spawnAcks().find((m) => m.spawnReqId === spawnReqId);
    if (ack !== undefined) return ack;
    await loop.timeout(10);
  }
  throw new Error(`Timed out waiting for SPAWN_ACK ${spawnReqId}`);
}

describe('Remote Realm capability narrowing and bootstrapData validation (H3)', () => {
  it('preserves parent blocks across empty rules, ImportMap.inherit, and wildcard inherits', (t) => {
    const parent = normaliseRules([
      { pattern: 'fino:file', directive: 'block' },
      { pattern: 'fino:ffi', directive: 'block' },
    ]);

    const withEmpty = mergeEffectiveWireRules(parent, []);
    t.equal(
      resolveWireDirective(withEmpty, 'fino:file')?.type,
      'block',
      'empty child rules preserve parent block',
    );

    const withInheritAll = mergeEffectiveWireRules(
      parent,
      normaliseRules(ImportMap.inherit([]).toRules()),
    );
    t.equal(
      resolveWireDirective(withInheritAll, 'fino:file')?.type,
      'block',
      'ImportMap.inherit([]) does not erase parent block',
    );
    t.equal(
      withInheritAll.some((r) => r.pattern === '*' && r.directive.type === 'inherit'),
      false,
      'no bare inherit * escapes to undo parent rules on a remote worker',
    );

    const withWildcardHole = mergeEffectiveWireRules(
      parent,
      normaliseRules(ImportMap.deny([{ pattern: 'fino:*', directive: 'inherit' }]).toRules()),
    );
    t.equal(
      resolveWireDirective(withWildcardHole, 'fino:file')?.type,
      'block',
      'fino:* inherit clips blocked fino:file underneath it',
    );
    t.equal(
      resolveWireDirective(withWildcardHole, 'fino:net')?.type,
      'inherit',
      'unblocked fino:net remains allowed under fino:*',
    );

    t.throws(
      () =>
        assertRulesWithinCeiling(
          parent,
          'file:///app/worker.ts',
          normaliseRules([
            { pattern: 'fino:file', directive: { type: 'remap', target: 'fino:net' } },
          ]),
        ),
      /escalates past ceiling block/,
      'remapping a ceiling-blocked specifier is rejected',
    );
  });

  it('enforces local authorizeRealm and entry narrowing before remote spawn', async (t) => {
    // Child Realm denied `fino:file` attempts to spawn a remote Realm that
    // escalates `fino:file` or uses a blocked entry; both must fail locally
    // before touching any cluster transport.
    const child = Realm.fromSource(
      `
      import { Realm, ImportMap } from 'fino:realm';
      export default () => {
        let remapErr = '';
        try {
          new Realm({
            entry: 'file:///app/child.ts',
            remote: true,
            overrides: [{ pattern: 'fino:file', directive: { type: 'remap', target: 'fino:net' } }],
          });
        } catch (err) {
          remapErr = String(err);
        }
        let blockedEntryErr = '';
        try {
          new Realm({
            entry: 'fino:file',
            remote: true,
          });
        } catch (err) {
          blockedEntryErr = String(err);
        }
        return { remapErr, blockedEntryErr };
      };
    `,
      {
        overrides: ImportMap.inherit([{ pattern: 'fino:file', directive: 'block' }]),
      },
    );
    try {
      const result = (await child.call()) as { remapErr: string; blockedEntryErr: string };
      t.match(
        result.remapErr,
        /escalates past parent block/i,
        'remote spawn runs local authorizeRealm and rejects escalation',
      );
      t.match(
        result.blockedEntryErr,
        /blocked for the Realm's creator/i,
        'remote spawn rejects an entry blocked in the calling Realm',
      );
    } finally {
      child.terminate();
    }
  });

  it('rejects untrusted bootstrapData fields and enforces worker ceiling in ClusterClient.#handleSpawn', async (t) => {
    const transport = new MockWorkerTransport('worker-sec');
    const client = new ClusterClient(transport as never, 'worker-sec', {
      ceilingRules: [{ pattern: 'fino:file', directive: 'block' }],
    });
    client.start();
    const entry = `file://${fixturesRoot}/hello.ts`;
    try {
      const badPayloads: Array<{ id: string; bootstrapData: unknown; pattern: RegExp }> = [
        {
          id: 'bad-sandbox',
          bootstrapData: { sandbox: { mode: 'strict' } },
          pattern: /unsupported remote bootstrapData field 'sandbox'/,
        },
        {
          id: 'bad-coverage',
          bootstrapData: { coverage: { realmId: 'x' } },
          pattern: /unsupported remote bootstrapData field 'coverage'/,
        },
        {
          id: 'bad-deterministic',
          bootstrapData: { deterministic: { seed: 1 } },
          pattern: /unsupported remote bootstrapData field 'deterministic'/,
        },
        {
          id: 'bad-inherited-rules',
          bootstrapData: { inheritedRules: [] },
          pattern: /unsupported remote bootstrapData field 'inheritedRules'/,
        },
        {
          id: 'bad-otel-scheme',
          bootstrapData: { cliOtel: { endpoint: 'file:///etc/passwd' } },
          pattern: /http: or https:/,
        },
        {
          id: 'bad-otel-extra',
          bootstrapData: { cliOtel: { endpoint: 'http://127.0.0.1:4318', evil: true } },
          pattern: /unsupported remote bootstrapData\.cliOtel field 'evil'/,
        },
      ];

      for (const item of badPayloads) {
        transport.inject('__seed__', {
          t: 'SPAWN',
          spawnReqId: item.id,
          parentPortId: 'seed/p-1',
          config: {
            entry,
            root: fixturesRoot,
            rules: [],
            bootstrapData: item.bootstrapData,
          },
        });
        const ack = await waitForAck(transport, item.id);
        t.equal(ack.ok, false, `${item.id} is rejected`);
        t.match(String(ack.error), item.pattern, `${item.id} returns expected rejection error`);
      }

      // Remote rule attempting to bypass worker ceiling is rejected.
      transport.inject('__seed__', {
        t: 'SPAWN',
        spawnReqId: 'ceiling-escalation',
        parentPortId: 'seed/p-2',
        config: {
          entry,
          root: fixturesRoot,
          rules: [{ pattern: 'fino:file', directive: { type: 'remap', target: 'fino:net' } }],
        },
      });
      const ceilingAck = await waitForAck(transport, 'ceiling-escalation');
      t.equal(ceilingAck.ok, false, 'escalation past worker ceiling is rejected');
      t.match(String(ceilingAck.error), /escalates past ceiling block/i);

      // Remote child spawned under worker ceiling blocking `fino:file` cannot
      // import `fino:file` even when the SPAWN request passed empty rules.
      transport.inject('__seed__', {
        t: 'SPAWN',
        spawnReqId: 'ceiling-enforced-import',
        parentPortId: 'seed/p-3',
        config: {
          entry: 'realm:remote-file-probe.ts',
          root: fixturesRoot,
          rules: [
            {
              pattern: 'realm:remote-file-probe.ts',
              directive: {
                type: 'source',
                code: "import 'fino:file';\n",
                source_map: '',
              },
            },
          ],
        },
      });
      const enforcedAck = await waitForAck(transport, 'ceiling-enforced-import');
      t.equal(enforcedAck.ok, true, 'spawn accepted with worker ceiling applied');
      // Wait for REALM_EXIT carrying the blocked-import error from the child.
      const deadline = Date.now() + 15_000;
      let exitMsg: Extract<ClusterMessage, { t: 'REALM_EXIT' }> | undefined;
      while (Date.now() < deadline && exitMsg === undefined) {
        exitMsg = transport.sent
          .map((s) => s.msg)
          .find(
            (m): m is Extract<ClusterMessage, { t: 'REALM_EXIT' }> =>
              m.t === 'REALM_EXIT' && m.realmId === enforcedAck.childPortId,
          );
        if (exitMsg === undefined) await loop.timeout(10);
      }
      t.ok(exitMsg !== undefined, 'remote child exited');
      t.match(
        String(exitMsg?.error),
        /blocked|denied|fino:file/i,
        'worker ceiling prevented remote child from importing fino:file',
      );

      // Valid allowlisted cliOtel bootstrapData is still accepted.
      transport.inject('__seed__', {
        t: 'SPAWN',
        spawnReqId: 'valid-otel',
        parentPortId: 'seed/p-4',
        config: {
          entry,
          root: fixturesRoot,
          rules: [],
          bootstrapData: { cliOtel: { endpoint: 'http://127.0.0.1:4318' } },
        },
      });
      const validAck = await waitForAck(transport, 'valid-otel');
      t.equal(validAck.ok, true, 'valid allowlisted cliOtel bootstrapData is accepted');
    } finally {
      await client.stop();
    }
  });
});

describe('Child bootstrap ignores untrusted RealmOptions.data.cliOtel (M1)', () => {
  it('does not initialize OTLP export from RealmOptions.data.cliOtel when otlpEndpoint is false', async (t) => {
    let requests = 0;
    const collector = serveHttp({ port: 0 }, (() => {
      requests++;
      return new Response('', { status: 200 });
    }) as never);
    const endpoint = `http://127.0.0.1:${collector.port}/v1/traces`;
    try {
      const child = Realm.fromSource(
        `
        export default () => {
          console.log('child-ran-without-otel');
          return 'ok';
        };
      `,
        {
          otlpEndpoint: false,
          overrides: ImportMap.deny([]),
          data: { cliOtel: { endpoint } },
        },
      );
      try {
        t.equal(await child.call(), 'ok', 'child runs normally');
        await child.run();
      } finally {
        child.terminate();
      }
      await loop.timeout(50);
      t.equal(requests, 0, 'no OTLP HTTP export was made to untrusted data.cliOtel.endpoint');
    } finally {
      await collector.close();
    }
  });

  it('does not fall back to RealmOptions.data.cliOtel when otlpEndpoint is omitted', async (t) => {
    let requests = 0;
    const collector = serveHttp({ port: 0 }, (() => {
      requests++;
      return new Response('', { status: 200 });
    }) as never);
    const endpoint = `http://127.0.0.1:${collector.port}/v1/traces`;
    try {
      const child = Realm.fromSource(
        `
        export default () => 'ok';
      `,
        {
          overrides: ImportMap.deny([]),
          data: { cliOtel: { endpoint } },
        },
      );
      try {
        t.equal(await child.call(), 'ok');
        await child.run();
      } finally {
        child.terminate();
      }
      await loop.timeout(50);
      t.equal(requests, 0, 'omitted otlpEndpoint does not read data.cliOtel.endpoint');
    } finally {
      await collector.close();
    }
  });
});

describe('Child Realm control-plane isolation via globalThis.realmPort (M2)', () => {
  it('hides _addControlHandler, observe, and internal dispatch hooks and resists Terminate suppression', async (t) => {
    const child = Realm.fromSource(
      `
      import { port as selfPort } from 'fino:realm/self';
      const rp = (globalThis as any).realmPort;
      const seenTarget: { same: boolean; hasAddControl: boolean; hasObserve: boolean; hasDispatch: boolean } = {
        same: false,
        hasAddControl: false,
        hasObserve: false,
        hasDispatch: false,
      };
      const gotPing = new Promise<void>((resolve) => {
        rp.addEventListener('message', (ev: any) => {
          seenTarget.same = ev.target === rp && ev.currentTarget === rp;
          seenTarget.hasAddControl = typeof ev.target?._addControlHandler !== 'undefined';
          seenTarget.hasObserve = typeof ev.target?.observe !== 'undefined';
          seenTarget.hasDispatch = typeof ev.target?._dispatchMessage !== 'undefined';
          resolve();
        });
      });
      rp.start();
      rp.postMessage({
        ready: true,
        sameAsSelf: selfPort === rp,
        addControlType: typeof rp._addControlHandler,
        observeType: typeof rp.observe,
        dispatchType: typeof rp._dispatchMessage,
        drainType: typeof rp._drain,
        releaseType: typeof rp._release,
      });
      await gotPing;
      rp.postMessage({ targetCheck: seenTarget });
      // Hostile tamper attempts: monkey-patch internal methods and close the
      // public facade while keeping a timer alive. Cooperative Terminate from
      // the parent must still reach the runtime and stop this Realm.
      rp._dispatchMessage = () => {};
      rp._drain = () => {};
      rp.close();
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    `,
      {
        overrides: ImportMap.deny([{ pattern: 'fino:realm/self', directive: 'inherit' }]),
      },
    );

    const messages: Array<Record<string, unknown>> = [];
    const gotTwo = new Promise<void>((resolve) => {
      child.port.addEventListener('message', (ev) => {
        const data = (ev as unknown as { data: Record<string, unknown> }).data;
        messages.push(data);
        if (messages.length === 1) {
          child.port.postMessage('ping');
        } else if (messages.length === 2) {
          resolve();
        }
      });
    });
    child.port.start();
    const runPromise = child.run();
    try {
      await gotTwo;
      const report = messages[0]!;
      t.equal(report.sameAsSelf, true, 'fino:realm/self.port is the same restricted facade');
      t.equal(report.addControlType, 'undefined', '_addControlHandler is not exposed on realmPort');
      t.equal(report.observeType, 'undefined', 'observe is not exposed on realmPort');
      t.equal(report.dispatchType, 'undefined', '_dispatchMessage is not exposed on realmPort');
      t.equal(report.drainType, 'undefined', '_drain is not exposed on realmPort');
      t.equal(report.releaseType, 'undefined', '_release is not exposed on realmPort');

      const targetCheck = messages[1]!.targetCheck as Record<string, boolean>;
      t.equal(targetCheck.same, true, 'MessageEvent target/currentTarget is the public facade');
      t.equal(targetCheck.hasAddControl, false, 'ev.target does not leak _addControlHandler');
      t.equal(targetCheck.hasObserve, false, 'ev.target does not leak observe');
      t.equal(targetCheck.hasDispatch, false, 'ev.target does not leak _dispatchMessage');

      // Cooperative terminate (NOT force: true) must still terminate the child
      // promptly despite the child tampering with realmPort and calling close().
      child.terminate();
      const timer = loop.timeout(3_000);
      timer.unref();
      const outcome = await Promise.race([
        runPromise.then(() => 'terminated'),
        timer.then(() => 'timed-out'),
      ]);
      timer.cancel();
      t.equal(outcome, 'terminated', 'cooperative terminate() was not suppressed by child');
    } finally {
      child.terminate({ force: true });
      await runPromise.catch(() => {});
    }
  });
});
