/**
 * internal:security/secrets — redacting secret wrapper, provider seam, and
 * allowlist-backed Realm `Facade` grant.
 *
 * `SecretValue` wraps sensitive data so accidental string coercion, template
 * interpolation, or JSON serialization yields `'[redacted]'` while explicit
 * consumption goes through `reveal()`. `SecretProvider` abstracts secret
 * resolution (config, cluster store, vault), and `SecretGrant` narrows a
 * provider to an exact name allowlist that can be exposed safely to a child
 * Realm via `facade()`.
 *
 * Re-exported publicly by `fino:config`.
 *
 * @internal
 */
import { Facade } from 'fino:realm';

/**
 * Error thrown when a secret grant rejects an ungranted, unavailable, or
 * invalid secret lookup.
 */
export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretError';
  }
}

/**
 * A value tagged as secret after config validation.
 *
 * Rendering a secret through strings, JSON, or template interpolation produces
 * `[redacted]`. Call `reveal()` only at the boundary that consumes the secret.
 *
 * ```ts no_run
 * import { SecretValue } from 'fino:config';
 *
 * const token = new SecretValue('token');
 * String(token); // [redacted]
 * token.reveal(); // token
 * ```
 */
export class SecretValue<T = unknown> {
  readonly #value: T;

  /**
   * Tag a validated value as secret.
   *
   * `value` is retained behind the explicit `reveal()` boundary.
   */
  constructor(value: T) {
    this.#value = value;
  }

  /**
   * Return the underlying secret value.
   *
   * Keep this call close to the API that needs the plaintext so logs and
   * telemetry continue to receive the redacting wrapper by default.
   */
  reveal(): T {
    return this.#value;
  }

  /**
   * Render a redaction marker instead of the secret.
   */
  toString(): string {
    return '[redacted]';
  }

  /**
   * Serialize a redaction marker instead of the secret.
   */
  toJSON(): string {
    return '[redacted]';
  }

  /**
   * Redact implicit primitive coercion, including template interpolation.
   */
  [Symbol.toPrimitive](): string {
    return '[redacted]';
  }
}

/**
 * Provider seam used to resolve secrets by deployment-defined name.
 *
 * A local config provider, cluster secret store, or managed secret service can
 * implement this interface without changing realm grant code.
 */
export interface SecretProvider {
  /**
   * Resolve one named secret, or return `undefined` when it does not exist.
   */
  get(name: string): Promise<SecretValue | undefined>;
}

/** Options for customizing {@link SecretGrant} behavior. */
export interface SecretGrantOptions {
  /** Optional error factory used when rejecting denied or unavailable names. */
  createError?: (message: string) => Error;
}

/**
 * An exact allowlist granting selected provider secrets to a consumer.
 *
 * The grant can be used directly or converted to a Realm `Facade`. The facade
 * reveals plaintext only after its name passes the grant allowlist, avoiding
 * ambient process environment access in the child.
 */
export class SecretGrant {
  readonly #provider: SecretProvider;
  readonly #names: Set<string>;
  readonly #createError: (message: string) => Error;

  /**
   * Create an exact-name grant over a provider.
   */
  constructor(provider: SecretProvider, names: Iterable<string>, options?: SecretGrantOptions) {
    this.#provider = provider;
    this.#names = new Set(names);
    this.#createError = options?.createError ?? ((message) => new SecretError(message));
  }

  /**
   * Resolve a granted secret.
   *
   * Ungranted and missing names reject without disclosing any secret value.
   */
  async get(name: string): Promise<SecretValue> {
    if (!this.#names.has(name)) {
      throw this.#createError(`Secret '${name}' is not granted`);
    }
    const value = await this.#provider.get(name);
    if (value === undefined) {
      throw this.#createError(`Granted secret '${name}' is unavailable`);
    }
    return value;
  }

  /**
   * Create a synthetic module exposing `get(name)` to a child Realm.
   *
   * The child receives only the revealed value of an explicitly granted name.
   */
  facade(specifier = 'fino:config/secrets'): Facade {
    return new Facade(specifier, ['get']).handle('get', async (name) => {
      if (typeof name !== 'string') {
        throw this.#createError('Secret name must be a string');
      }
      return (await this.get(name)).reveal();
    });
  }
}
