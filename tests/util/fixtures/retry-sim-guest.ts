import { retry } from 'fino:retry';

/** Retries three failures with hour-scale backoff; only virtual time can make this fast. */
export default async function (): Promise<unknown> {
  const startedAt = Date.now();
  const attemptsAt: number[] = [];
  const value = await retry(
    ({ attempt }) => {
      attemptsAt.push(Date.now() - startedAt);
      if (attempt <= 3) throw new Error(`transient ${attempt}`);
      return 'done';
    },
    { maxAttempts: 4, baseDelayMs: 3_600_000, jitter: 'none', maxDelayMs: Infinity },
  );
  return { value, attemptsAt, elapsed: Date.now() - startedAt };
}
