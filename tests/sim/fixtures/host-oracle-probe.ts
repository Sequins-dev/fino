// Probes directory listing and module resolution for host-filesystem leaks.
import { DirEntry, DiskFileSystem } from 'fino:file';

async function attempt(operation: () => unknown): Promise<unknown> {
  try {
    return await operation();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export default async function (hostDir: string) {
  const names = async (list: Promise<{ name: string }[]>) =>
    (await list).map((entry) => entry.name).sort();
  return {
    virtual: await names((await new DiskFileSystem().dir('/etc')).entries()),
    detached: await attempt(() => names(new DirEntry('dir', hostDir, null, 4).entries())),
    resolveExisting: await attempt(() => import.meta.resolve(`${hostDir}/present.ts`)),
    resolveMissing: await attempt(() => import.meta.resolve(`${hostDir}/absent.ts`)),
    importExisting: await attempt(() => import(`${hostDir}/present.ts`)),
    importMissing: await attempt(() => import(`${hostDir}/absent.ts`)),
  };
}
