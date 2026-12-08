import { withDeadline } from 'internal:abort';

/** Wait on a never-settling operation under a 60s deadline; report virtual elapsed time. */
export default async function (): Promise<{ elapsed: number; name: string; message: string }> {
  const started = Date.now();
  try {
    await withDeadline(() => new Promise<never>(() => {}), { timeoutMs: 60_000 });
    return { elapsed: -1, name: 'none', message: 'resolved' };
  } catch (error) {
    return {
      elapsed: Date.now() - started,
      name: (error as Error).name,
      message: (error as Error).message,
    };
  }
}
