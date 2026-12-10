/**
 * internal:ai/runtime/retry — per-model retry and cross-model fallback
 * streaming for `AgentRuntime`.
 *
 * Each model in `[model, ...fallback]` gets the full retry budget via
 * `fino:retry`. Errors after streaming has already yielded an event abort both
 * retry and fallback so partial output is never replayed.
 *
 * @internal
 */
import type { GenerateRequest, Model, StreamEvent } from 'fino:ai/model';
import { ModelError } from 'internal:ai/shared';
import { retry } from 'fino:retry';
import {
  modelId,
  normalizeThrown,
  providerName,
  type AgentEvent,
  type RetryOptions,
} from './types.ts';

function defaultRetryable(err: Error): boolean {
  if (err instanceof ModelError) return err.status === 429 || err.status >= 500;
  return false;
}

/** Carries an error that must end the whole fallback loop, not just retries. */
class StopFallback {
  constructor(readonly error: Error) {}
}

/** Carries an error that ends retries for the current model only. */
class NextModel {
  constructor(readonly error: Error) {}
}

/** Stream one model turn with per-model retries and ordered fallback models. */
export async function streamWithRetryAndFallback(opts: {
  model: Model;
  fallback: readonly Model[];
  retryOptions?: RetryOptions;
  req: GenerateRequest;
  onEvent?: (ev: AgentEvent) => void;
}): Promise<{
  events: StreamEvent[];
  activeModel: Model;
}> {
  const { model, fallback, retryOptions, req, onEvent } = opts;
  const maxRetries = retryOptions?.maxRetries ?? 0;
  const baseDelayMs = retryOptions?.baseDelayMs ?? 500;
  const maxDelayMs = retryOptions?.maxDelayMs ?? 3e4;
  const retryOn = retryOptions?.retryOn;
  const models = [model, ...fallback];
  let lastErr: Error | null = null;
  for (const activeModel of models) {
    if (activeModel !== model) {
      onEvent?.({
        type: 'fallback',
        model: modelId(activeModel),
        provider: providerName(activeModel),
      });
    }
    try {
      return await retry(
        async () => {
          const events: StreamEvent[] = [];
          let midStream = false;
          try {
            for await (const ev of activeModel.stream(req)) {
              midStream = true;
              events.push(ev);
              onEvent?.({
                type: 'model_event',
                event: ev,
              });
            }
          } catch (thrown) {
            const error = normalizeThrown(thrown);
            if (midStream) throw new StopFallback(error);
            // An abort is the caller's decision, never a provider failure to retry.
            if (req.signal?.aborted) throw new StopFallback(req.signal.reason);
            const retryable = retryOn ? retryOn(error) : defaultRetryable(error);
            throw retryable ? error : new NextModel(error);
          }
          const stop = events.find(
            (
              e,
            ): e is Extract<
              StreamEvent,
              {
                type: 'stop';
              }
            > => e.type === 'stop',
          );
          if (stop && (stop.reason === 'refusal' || stop.reason === 'content_filter')) {
            throw new NextModel(new ModelError(`Model refused: ${stop.reason}`, { status: 0 }));
          }
          return {
            events,
            activeModel,
          };
        },
        {
          name: 'fino:ai',
          maxAttempts: maxRetries + 1,
          baseDelayMs,
          maxDelayMs,
          signal: req.signal,
          // The model's own retryOn ran inside the attempt; wrappers mean stop.
          retryOn: (error) => !(error instanceof StopFallback || error instanceof NextModel),
          onRetry: ({ attempt, delayMs }) =>
            onEvent?.({
              type: 'retry',
              attempt,
              model: modelId(activeModel),
              provider: providerName(activeModel),
              delayMs,
            }),
        },
      );
    } catch (thrown) {
      if (thrown instanceof StopFallback) throw thrown.error;
      if (req.signal?.aborted) throw req.signal.reason;
      lastErr = thrown instanceof NextModel ? thrown.error : normalizeThrown(thrown);
    }
  }
  throw lastErr ?? new Error('All models exhausted');
}
