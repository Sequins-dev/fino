import { describe, it } from 'fino:test/test';
import {
  SecretError,
  SecretGrant,
  SecretValue,
  type SecretProvider,
} from 'internal:security/secrets';
import { ImportMap, Realm } from 'fino:realm';

describe('internal:security/secrets', () => {
  it('redacts SecretValue across string, template, and JSON conversions while allowing reveal()', (t) => {
    const secret = new SecretValue('top-secret-value');
    t.equal(String(secret), '[redacted]');
    t.equal(`${secret}`, '[redacted]');
    t.equal(JSON.stringify({ token: secret }), '{"token":"[redacted]"}');
    t.equal(secret.reveal(), 'top-secret-value');
  });

  it('enforces exact allowlist and availability checks on SecretGrant', async (t) => {
    const entries = new Map<string, SecretValue>([
      ['db.password', new SecretValue('hunter2')],
      ['admin.key', new SecretValue('super-secret')],
    ]);
    const provider: SecretProvider = {
      async get(name) {
        return entries.get(name);
      },
    };
    const grant = new SecretGrant(provider, ['db.password', 'missing.key']);

    t.equal((await grant.get('db.password')).reveal(), 'hunter2');
    await t.rejects(
      () => grant.get('admin.key'),
      (err) => err instanceof SecretError && /not granted/i.test(err.message),
    );
    await t.rejects(
      () => grant.get('missing.key'),
      (err) => err instanceof SecretError && /unavailable/i.test(err.message),
    );
  });

  it('exposes only granted secrets across a Realm Facade boundary', async (t) => {
    const provider: SecretProvider = {
      async get(name) {
        return name === 'api.key' ? new SecretValue('granted-key') : undefined;
      },
    };
    const grant = new SecretGrant(provider, ['api.key']);
    const realm = Realm.fromSource<
      () => Promise<{ value: string; denied: string; badType: string }>
    >(
      `
      import { get } from 'test:secrets';
      export default async function () {
        let denied = '';
        let badType = '';
        try {
          await get('other.key');
        } catch (err) {
          denied = String(err);
        }
        try {
          await get(123);
        } catch (err) {
          badType = String(err);
        }
        return { value: await get('api.key'), denied, badType };
      }
      `,
      {
        overrides: ImportMap.deny([
          { pattern: 'test:secrets', directive: grant.facade('test:secrets') },
        ]),
      },
    );

    const result = await realm.call();
    t.equal(result.value, 'granted-key');
    t.ok(result.denied.includes('not granted'));
    t.ok(result.badType.includes('must be a string'));
  });
});
