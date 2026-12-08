/**
 * Benchmarks for fino:context/topic
 *
 * Run with: cargo run -- bench benchmarks/context/topic.bench.ts
 */
import { topic, tracingTopic } from 'fino:context/topic';
import { bench } from 'fino:bench';
const messages = topic<{
  value: number;
}>('bench:topic');
bench('Topic publish/subscribe', (b) => {
  b.measure('topic lookup', () => topic('bench:topic'));
  b.measure('subscribe/unsubscribe', () => {
    const subscription = messages.subscribe(() => undefined);
    subscription.dispose();
  });
  b.measure('publish without subscribers', () => messages.publish({ value: 1 }));
});
const traced = tracingTopic<{ value: number }>('bench:tracing');
const observed = tracingTopic<{ value: number }>('bench:tracing:observed');
observed.end.subscribe(() => undefined);
const work = () => 1;
bench('TracingTopic trace', (b) => {
  b.measure('direct call baseline', work);
  b.measure('trace without subscribers', () => traced.trace({ value: 1 }, work));
  b.measure('trace with an end subscriber', () => observed.trace({ value: 1 }, work));
});
