import { RateLimiter } from 'fino:ratelimit';

/** Waits through hour-scale limits; only virtual time can make this fast. */
export default async function (): Promise<unknown> {
  const limiter = new RateLimiter({ limit: 1, windowMs: 3_600_000, algorithm: 'fixed-window' });
  const startedAt = Date.now();
  const admittedAt: number[] = [];
  for (let i = 0; i < 3; i++) {
    await limiter.wait('k');
    admittedAt.push(Date.now() - startedAt);
  }
  return { admittedAt };
}
