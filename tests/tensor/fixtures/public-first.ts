/** Loads the tensor modules through `fino:tensor` first, in a fresh Realm. */
import { tensor } from 'fino:tensor';

export default async function (): Promise<number[]> {
  return Array.from(await tensor([1, 2]).add(1).mul(2).data(), Number);
}
