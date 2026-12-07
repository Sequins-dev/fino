/** Loads the tensor modules through an operation module first, in a fresh Realm. */
import { binary } from 'internal:tensor/dispatch';

export default async function (): Promise<number[]> {
  const { tensor } = await import('fino:tensor');
  return Array.from(await binary('mul', tensor([1, 2]).add(1), 2).data(), Number);
}
