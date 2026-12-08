/**
 * internal:opentelemetry/instrumentations/application-topic — spans for
 * application-defined tracing topics.
 *
 * Libraries can stay observable without depending on OpenTelemetry by
 * describing their operations with `tracingTopic(name)` from
 * `fino:context/topic`. `ApplicationTopicInstrumentation` turns the named tracing
 * topics into spans: one span per traced operation, from its `start` phase to
 * its `end` (or `error`) phase, correlated by message identity.
 *
 * The span honours the message's trace fields like the runtime's own
 * instrumentations: `parent` (a carrier to use as the parent), `links`
 * (carriers recorded as links), and `carrier` (the span context is injected
 * into it so the producer can forward it). Code inside `trace(message, fn)`,
 * `scope.run(fn)`, and `scope.iterate(...)` runs with the span active.
 *
 * ```ts no_run
 * import { ApplicationTopicInstrumentation } from 'internal:opentelemetry/instrumentations/application-topic';
 *
 * const handle = new ApplicationTopicInstrumentation({ topics: ['app:billing:charge'] }).enable(sdk);
 * handle.dispose();
 * ```
 *
 * @internal
 */
import type { Attributes, Disposable, OtelSdkLike } from '../common.ts';
import { disposeAll, errorTypeAttributes, instrumentSpans } from './_topic-spans.ts';

/**
 * One tracing topic to record, with optional span naming and attributes.
 *
 * ```ts no_run
 * import type { ApplicationTopicSpec } from 'internal:opentelemetry/instrumentations/application-topic';
 *
 * const spec: ApplicationTopicSpec = {
 *   name: 'app:billing:charge',
 *   spanName: (message) => `charge ${message.orderId}`,
 *   kind: 'client',
 * };
 * ```
 *
 * @internal
 */
export interface ApplicationTopicSpec {
  /** Tracing topic name, as passed to `tracingTopic(name)`. */
  name: string;
  /** Span name for one operation; defaults to the topic name. */
  spanName?(message: Record<string, any>): string;
  /** Span kind; defaults to `internal`. */
  kind?: 'internal' | 'client' | 'server' | 'producer' | 'consumer';
  /** Start attributes derived from the message. */
  attributes?(message: Record<string, any>): Attributes;
  /** Attributes added when the operation ends successfully. */
  endAttributes?(message: Record<string, any>): Attributes;
  /** Also record a `<metric>` duration histogram (seconds) under this name. */
  durationMetric?: string;
}

/**
 * Options for `ApplicationTopicInstrumentation`.
 *
 * ```ts no_run
 * import type { ApplicationTopicInstrumentationOptions } from 'internal:opentelemetry/instrumentations/application-topic';
 *
 * const options: ApplicationTopicInstrumentationOptions = { topics: ['app:job'], scope: 'my-lib' };
 * ```
 *
 * @internal
 */
export interface ApplicationTopicInstrumentationOptions {
  /** Tracing topics to record: bare names or detailed specs. */
  topics: ReadonlyArray<string | ApplicationTopicSpec>;
  /** Instrumentation scope name for the spans; defaults to `fino.application-topic`. */
  scope?: string;
}

/**
 * Instrumentation for application tracing topics. See the module overview.
 *
 * ```ts no_run
 * import { ApplicationTopicInstrumentation } from 'internal:opentelemetry/instrumentations/application-topic';
 *
 * const instrumentation = new ApplicationTopicInstrumentation({ topics: ['app:job'] });
 * ```
 *
 * @internal
 */
export class ApplicationTopicInstrumentation {
  /** Normalized topic specs recorded by `enable`. */
  #specs: ApplicationTopicSpec[];
  /** Scope name stamped on every span. */
  #scope: string;

  /**
   * Choose the tracing topics to record.
   *
   * ```ts no_run
   * import { ApplicationTopicInstrumentation } from 'internal:opentelemetry/instrumentations/application-topic';
   *
   * new ApplicationTopicInstrumentation({ topics: [{ name: 'app:job', kind: 'consumer' }] });
   * ```
   */
  constructor(options: ApplicationTopicInstrumentationOptions) {
    if (!options || !Array.isArray(options.topics)) {
      throw new TypeError('ApplicationTopicInstrumentation: options.topics must be an array');
    }
    this.#specs = options.topics.map((topic) => {
      const spec = typeof topic === 'string' ? { name: topic } : topic;
      if (typeof spec?.name !== 'string' || spec.name.length === 0) {
        throw new TypeError('ApplicationTopicInstrumentation: every topic needs a non-empty name');
      }
      return spec;
    });
    this.#scope = options.scope ?? 'fino.application-topic';
  }

  /**
   * Subscribe to each configured tracing topic and record spans on `sdk`.
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { ApplicationTopicInstrumentation } from 'internal:opentelemetry/instrumentations/application-topic';
   *
   * const handle = new ApplicationTopicInstrumentation({ topics: ['app:job'] }).enable(sdk);
   * handle.dispose();
   * ```
   */
  enable(sdk: OtelSdkLike): Disposable {
    return disposeAll(
      this.#specs.map((spec) =>
        instrumentSpans<Record<string, any>>(sdk, {
          scope: this.#scope,
          topics: {
            start: `${spec.name}:start`,
            end: `${spec.name}:end`,
            error: `${spec.name}:error`,
          },
          kind: spec.kind ?? 'internal',
          name: (message) => (spec.spanName ? spec.spanName(message) : spec.name),
          ...(spec.attributes ? { attributes: spec.attributes } : {}),
          ...(spec.endAttributes
            ? { endAttributes: (end: Record<string, any>) => spec.endAttributes!(end) }
            : {}),
          recordException: true,
          ...(spec.durationMetric
            ? {
                metrics: {
                  duration: { name: spec.durationMetric },
                  attributes: (_start: object, end: object | undefined, failed: boolean) =>
                    errorTypeAttributes(end, failed),
                },
              }
            : {}),
        }),
      ),
    );
  }
}
