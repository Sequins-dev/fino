/**
 * fino:ai/gateway — per-key model policy and credential-safe realm facades.
 *
 * `GatewayPolicy` applies a keyed `fino:ratelimit` limiter (a fixed window by
 * default) backed by any atomic, expiring store. `gatewayModel()` applies it immediately before provider
 * work. `modelFacade()` keeps the real model and its credentials in the parent
 * realm while exposing only generation methods to a child.
 *
 * ```ts no_run
 * import { memoryStore } from 'fino:store';
 * import { gatewayModel, GatewayPolicy } from 'fino:ai/gateway';
 *
 * const policy = new GatewayPolicy({
 *   store: memoryStore(),
 *   requests: 60,
 *   windowMs: 60000,
 * });
 * const tenantModel = gatewayModel(parentModel, { policy, key: 'tenant-42' });
 * ```
 */
import type { AtomicExpiringStore } from 'fino:store';
import type { GenerateRequest, Model, ModelStream } from 'fino:ai/model';
import { ModelStreamImpl } from 'internal:ai/shared';
import { Facade } from 'fino:realm';
import { RateLimiter, RateLimitError, type RateLimitAlgorithm } from 'fino:ratelimit';
/**
 * Gateway policy options.
 */
export interface GatewayPolicyOptions {
  /** Generic store used for atomic, expiring counters. */
  store: AtomicExpiringStore;
  /** Requests allowed for each key in one window. */
  requests: number;
  /** Window duration in milliseconds. */
  windowMs: number;
  /**
   * `fino:ratelimit` algorithm. Defaults to `'fixed-window'`, a hard quota per
   * window starting at a key's first request.
   */
  algorithm?: RateLimitAlgorithm;
  /** Deterministic clock hook. Defaults to `Date.now`. */
  clock?: () => number;
}
/**
 * Error returned when a gateway key has exhausted its current window.
 *
 * It is a `RateLimitError` from `fino:ratelimit`, so `fino:retry` honors its
 * `retryAfterMs`.
 */
export class GatewayRateLimitError extends RateLimitError {
  /** Create structured retry metadata for a rejected key. */
  constructor(key: string, retryAt: number, now: number, limit: number) {
    super(
      {
        allowed: false,
        key,
        limit,
        remaining: 0,
        retryAfterMs: Math.max(0, retryAt - now),
        resetAt: retryAt,
        now,
      },
      now,
      `AI gateway rate limit exceeded for ${key}`,
    );
    this.name = 'GatewayRateLimitError';
  }
}
/**
 * Per-key request policy for model calls, built on `fino:ratelimit`.
 *
 * Counters live in the given store under the `fino:ai:gateway` namespace, so
 * gateways sharing a store share quotas.
 */
export class GatewayPolicy {
  #limiter: RateLimiter;
  #clock: () => number;
  /**
   * Create a policy. Counters are isolated by the exact key passed to
   * `acquire()`.
   */
  constructor(options: GatewayPolicyOptions) {
    if (!Number.isInteger(options.requests) || options.requests <= 0) {
      throw new RangeError('requests must be a positive integer');
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new RangeError('windowMs must be positive');
    }
    this.#clock = options.clock ?? Date.now;
    this.#limiter = new RateLimiter({
      store: options.store,
      namespace: 'fino:ai:gateway',
      limit: options.requests,
      windowMs: options.windowMs,
      algorithm: options.algorithm ?? 'fixed-window',
      clock: this.#clock,
    });
  }
  /**
   * Consume one request from `key`, retrying optimistic-store conflicts.
   *
   * Throws `GatewayRateLimitError` before provider invocation when the key is
   * over its limit.
   */
  async acquire(key: string): Promise<{
    remaining: number;
    resetAt: number;
  }> {
    if (!key) throw new TypeError('gateway key must not be empty');
    const decision = await this.#limiter.take(key);
    if (!decision.allowed) {
      throw new GatewayRateLimitError(
        key,
        decision.now + decision.retryAfterMs,
        decision.now,
        decision.limit,
      );
    }
    return { remaining: decision.remaining, resetAt: decision.resetAt };
  }
}
/**
 * Options for `gatewayModel()`.
 */
export interface GatewayModelOptions {
  /** Policy checked before every generation. */
  policy: GatewayPolicy;
  /** Static key or parent-side resolver for the current tenant/API key. */
  key: string | (() => string);
}
/**
 * Wrap a model with per-key gateway policy.
 */
export function gatewayModel(base: Model, options: GatewayModelOptions): Model {
  const key = () => (typeof options.key === 'function' ? options.key() : options.key);
  return {
    id: base.id,
    name: base.name,
    provider: base.provider,
    capabilities: base.capabilities,
    stream(request: GenerateRequest): ModelStream {
      async function* events() {
        await options.policy.acquire(key());
        yield* base.stream(request);
      }
      return new ModelStreamImpl(events());
    },
    async generate(request: GenerateRequest) {
      await options.policy.acquire(key());
      return base.generate(request);
    },
  };
}
/**
 * Options for a child-realm model facade.
 */
export interface ModelFacadeOptions {
  /** Synthetic module specifier imported by the child. */
  specifier: string;
}
/**
 * Expose model generation without exposing the model object or credentials.
 *
 * `resolve` runs in the parent for every call. Return a newly configured model
 * to rotate credentials, or `null` to revoke access immediately.
 */
export function modelFacade(resolve: () => Model | null, options: ModelFacadeOptions): Facade {
  const current = () => {
    const model = resolve();
    if (model === null) throw new Error('Model capability has been revoked');
    return model;
  };
  return new Facade(options.specifier, ['generate'])
    .handle('generate', async (request) => current().generate(request as GenerateRequest))
    .stream('stream', async function* (request) {
      yield* current().stream(request as GenerateRequest);
    });
}
