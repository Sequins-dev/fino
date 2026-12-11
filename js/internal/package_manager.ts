/**
 * internal:package_manager — npm dependency installer for Fino projects.
 *
 * Backs the `fino install` command. Given a set of package specs (or an
 * existing `package.json`), it resolves versions against an npm-compatible
 * registry, downloads and integrity-checks each tarball, extracts packages into
 * `.fino/packages`, recursively installs their dependencies, and writes a flat
 * `.fino/package-map.json` that the internal module loader consumes to resolve
 * bare specifiers at runtime.
 *
 * Resolution follows npm semantics closely enough to be useful without cloning
 * npm: dist-tags are honored, semver ranges are matched via `fino:semver`, and
 * a package's entrypoints are derived from its `exports` map (including
 * conditional, array, and wildcard `*` forms) with a legacy `main`/`module`
 * fallback and deep-import probing when no `exports` field is present. Regular
 * and optional dependencies are installed transitively; optional failures are
 * downgraded to warnings while required failures propagate. Peer dependencies
 * are only warned about, never auto-installed.
 *
 * The registry defaults to the `FINO_NPM_REGISTRY` environment variable, or
 * `https://registry.npmjs.org` when unset. Builds that install from registries
 * should include OpenSSL so tarball integrity metadata is actually enforced;
 * without it, downloads are extracted unverified. SHA-1 `shasum` metadata is
 * accepted only as a legacy fallback when modern SRI (`sha256`/`sha384`/
 * `sha512`) metadata is absent or uses an unsupported algorithm.
 *
 * This is an `internal:*` module: it is importable only from other built-ins,
 * not from user code, and the public entry point is the `fino install` CLI.
 *
 * ```ts no_run
 *   import { installPackages } from 'internal:package_manager';
 *
 *   // Add packages to package.json and install everything into .fino/packages.
 *   await installPackages(['left-pad@^1.3.0', '@scope/util']);
 *
 *   // With no specs, install exactly what package.json already declares.
 *   await installPackages();
 * ```
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { DiskFileSystem } from 'fino:file';
import { dirname, join } from 'fino:file/path';
import { extractArchive } from 'fino:archive';
import { cwd, env } from 'fino:process';
import { compare, maxSatisfying } from 'fino:semver';
import { Scanner } from 'fino:parsing/scanner';
import { computeEntrypoints } from 'internal:package-exports';
import { PACKAGE_MAP_VERSION, writePackageMap, type PackageMapEntry } from 'internal:package-map';
import * as openssl from './openssl.ts';
import { verifySri } from './security/sri.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/**
 * Verify downloaded tarball bytes against a package's npm integrity metadata.
 *
 * `integrity` holds one or more SRI tokens from the registry's `dist.integrity`
 * field, such as `sha512-base64…`; when several supported tokens are present
 * the strongest algorithm (`sha512` over `sha384` over `sha256`) is the one
 * actually checked (matching any token at that strongest algorithm per W3C
 * SRI §3.3.3). `shasum` is the registry's legacy `dist.shasum` SHA-1 hex
 * value, used only as a fallback. `packageId` (for example `left-pad@1.3.0`) is
 * interpolated into error messages so failures name the offending package.
 *
 * Verification is a no-op when OpenSSL is unavailable — `cryptoAvailable` is
 * false — or when neither metadata field is supplied, so callers must ensure
 * crypto is present for enforcement to mean anything. When a usable SRI token
 * exists it is checked and a `shasum` fallback is ignored; a digest mismatch
 * throws. If the only SRI tokens use unsupported algorithms, or the integrity
 * string is malformed, that is tolerated only when a `shasum` is available to
 * fall back to — otherwise it throws. The SHA-1 fallback throws on mismatch.
 *
 * Throws an `Error` whose message begins `Integrity check failed for <id>` on
 * any digest mismatch, unsupported-only SRI without a shasum, or unparseable
 * integrity string without a shasum.
 *
 * ```ts no_run
 *   import { verifyTarballIntegrity } from 'internal:package_manager';
 *
 *   const bytes = await fetchBytes(dist.tarball);
 *   // Throws if the bytes don't match the registry's advertised digest.
 *   verifyTarballIntegrity(bytes, dist.integrity, dist.shasum, 'left-pad@1.3.0');
 * ```
 *
 * @internal
 */
export function verifyTarballIntegrity(
  bytes: Uint8Array,
  integrity: string | undefined,
  shasum: string | undefined,
  packageId: string,
): void {
  if (!openssl.cryptoAvailable) return;
  if (integrity) {
    const result = verifySri(bytes, integrity);
    if (result.outcome === 'match') return;
    if (result.outcome === 'mismatch') {
      const expected = result.strongest[0]!.token;
      throw new Error(
        `Integrity check failed for ${packageId}: expected ${expected.slice(0, 20)}…`,
      );
    }
    const unsupported = result.parsed.unsupported[0];
    if (unsupported && !shasum) {
      throw new Error(
        `Integrity check failed for ${packageId}: unsupported integrity algorithm "${unsupported.algorithm}"`,
      );
    }
    if (result.parsed.malformed && !shasum) {
      throw new Error(
        `Integrity check failed for ${packageId}: unrecognised integrity string "${integrity.slice(0, 30)}"`,
      );
    }
  }
  if (shasum) {
    const actualHex = encodeHex(openssl.digest('sha-1', bytes));
    if (actualHex !== shasum.toLowerCase()) {
      throw new Error(`Integrity check failed for ${packageId}: SHA-1 shasum mismatch`);
    }
  }
}

function splitPackageSpec(input: string): {
  name: string;
  range: string | null;
} {
  const text = String(input).trim();
  if (text.length === 0) throw new Error('Package name must not be empty');
  const scanner = new Scanner(text, {
    encoding: 'utf-8',
    format: 'package-spec',
  });
  if (scanner.eatChar('@')) {
    const scopeStart = scanner.mark();
    scanner.eatUntil((code) => code === 47);
    const scope = scanner.text(scopeStart);
    if (scope === '' || !scanner.eatChar('/'))
      throw new Error(`Invalid scoped package spec '${input}'`);
    const nameStart = scanner.mark();
    scanner.eatUntil((code) => code === 64);
    const packageName = scanner.text(nameStart);
    if (packageName === '') throw new Error(`Invalid scoped package spec '${input}'`);
    if (!scanner.eatChar('@'))
      return {
        name: `@${scope}/${packageName}`,
        range: null,
      };
    const rangeStart = scanner.mark();
    scanner.eatWhile(() => true);
    return {
      name: `@${scope}/${packageName}`,
      range: scanner.text(rangeStart) || null,
    };
  }
  const nameStart = scanner.mark();
  scanner.eatUntil((code) => code === 64);
  const name = scanner.text(nameStart);
  if (name === '') throw new Error(`Invalid package spec '${input}'`);
  if (!scanner.eatChar('@'))
    return {
      name,
      range: null,
    };
  const rangeStart = scanner.mark();
  scanner.eatWhile(() => true);
  return {
    name,
    range: scanner.text(rangeStart) || null,
  };
}

function encodePackageDirName(name: string, version: string): string {
  return `${name.replace(/\//g, '+')}@${version}`;
}

function encodeRegistryPackageName(name: string): string {
  return name.replace(/\//g, '%2f');
}

function chooseVersion(packument: any, range: string | null): string {
  const distTags = packument['dist-tags'] ?? {};
  if (range && distTags[range]) return distTags[range];
  const versions = Object.keys(packument.versions ?? {}).sort(compare);
  if (range == null || range === '' || range === '*' || range === 'latest') {
    const selected = maxSatisfying(versions, range);
    if (selected) return selected;
    throw new Error(`No version of '${packument.name}' matches '${range ?? 'latest'}'`);
  }
  const trimmedRange = range.trim();
  const useLowestMatch = trimmedRange.startsWith('^') || trimmedRange.startsWith('~');
  if (useLowestMatch) {
    for (const version of versions) {
      if (maxSatisfying([version], trimmedRange) === version) return version;
    }
  }
  const selected = maxSatisfying(versions, trimmedRange);
  if (selected) return selected;
  throw new Error(`No version of '${packument.name}' matches '${range ?? 'latest'}'`);
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return await res.json();
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Resolved root install plan derived from `package.json` and CLI package specs. */
export interface InstallPlan {
  pkgJson: any;
  roots: Record<string, string>;
  optionalRoots: Set<string>;
  explicitRequests: Map<string, string | null>;
}

/** Options for constructing a `PackageInstaller`. */
export interface PackageInstallerOptions {
  root?: string;
  registry?: string;
  fs?: DiskFileSystem;
}

/**
 * Stateful npm dependency installer bound to one project root and registry.
 *
 * Caches fetched packuments and installed package records for the duration of
 * an install pass and collects non-fatal optional/peer dependency warnings.
 *
 * @internal
 */
export class PackageInstaller {
  readonly root: string;
  readonly registry: string;
  readonly packageCache = new Map<string, PackageMapEntry>();
  readonly packumentCache = new Map<string, any>();
  readonly warnings: string[] = [];
  readonly #fs: DiskFileSystem;
  readonly #inProgress = new Set<string>();

  constructor(options: PackageInstallerOptions = {}) {
    this.root = options.root ?? cwd();
    this.registry = options.registry ?? env.FINO_NPM_REGISTRY ?? DEFAULT_REGISTRY;
    this.#fs = options.fs ?? new DiskFileSystem();
  }

  async #exists(path: string): Promise<boolean> {
    try {
      await this.#fs.lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  async #readJson(path: string): Promise<any> {
    return JSON.parse(textDecoder.decode(await this.#fs.readFile(path)));
  }

  async #writeJson(path: string, value: unknown): Promise<void> {
    await this.#fs.mkdirRecursive(dirname(path));
    await this.#fs.writeFile(path, textEncoder.encode(JSON.stringify(value, null, 2) + '\n'));
  }

  async #loadOrCreateRootPackageJson(): Promise<any> {
    const path = join(this.root, 'package.json').toString();
    if (await this.#exists(path)) return await this.#readJson(path);
    return {
      name: 'fino-app',
      type: 'module',
    };
  }

  /** Fetch and cache the npm packument document for `name`. */
  async fetchPackument(name: string): Promise<any> {
    const cached = this.packumentCache.get(name);
    if (cached) return cached;
    const data = await fetchJson(
      `${this.registry.replace(/\/$/, '')}/${encodeRegistryPackageName(name)}`,
    );
    this.packumentCache.set(name, data);
    return data;
  }

  /** Merge `packageSpecs` into `package.json` (when provided) and compute root dependencies. */
  async buildInstallPlan(packageSpecs: string[]): Promise<InstallPlan> {
    const pkgJson = await this.#loadOrCreateRootPackageJson();
    const pkgJsonPath = join(this.root, 'package.json').toString();
    const explicitRequests = new Map<string, string | null>();
    if (packageSpecs.length > 0) {
      const dependencies = { ...(pkgJson.dependencies ?? {}) };
      for (const spec of packageSpecs) {
        const { name, range } = splitPackageSpec(spec);
        dependencies[name] = range ?? '*';
        explicitRequests.set(name, range);
      }
      pkgJson.dependencies = dependencies;
      await this.#writeJson(pkgJsonPath, pkgJson);
    } else if (!(await this.#exists(pkgJsonPath))) {
      throw new Error('fino install: package.json not found');
    }
    const requiredRoots = {
      ...(pkgJson.dependencies ?? {}),
      ...(pkgJson.devDependencies ?? {}),
    };
    const optionalDeps = pkgJson.optionalDependencies ?? {};
    const roots = {
      ...requiredRoots,
      ...optionalDeps,
    };
    const optionalRoots = new Set<string>();
    for (const name of Object.keys(optionalDeps)) {
      if (!Object.prototype.hasOwnProperty.call(requiredRoots, name)) {
        optionalRoots.add(name);
      }
    }
    return {
      pkgJson,
      roots,
      optionalRoots,
      explicitRequests,
    };
  }

  /** Resolve, verify, extract, and recursively install one package and its dependencies. */
  async resolveAndInstall(
    name: string,
    range: string | null,
    optional: boolean = false,
  ): Promise<string | null> {
    try {
      const packument = await this.fetchPackument(name);
      const version = chooseVersion(packument, range);
      const packageId = `${name}@${version}`;
      if (this.packageCache.has(packageId) || this.#inProgress.has(packageId)) return packageId;
      this.#inProgress.add(packageId);
      try {
        const packageDirName = encodePackageDirName(name, version);
        const packagesRoot = join(this.root, '.fino', 'packages').toString();
        const tmpRoot = join(this.root, '.fino', 'tmp').toString();
        const packageBaseDir = join(packagesRoot, packageDirName).toString();
        const packageDir = join(packageBaseDir, 'package').toString();
        await this.#fs.mkdirRecursive(packagesRoot);
        await this.#fs.mkdirRecursive(tmpRoot);
        const tmpArchivePath = join(tmpRoot, `${packageDirName}.tgz`).toString();
        const tmpExtractDir = join(tmpRoot, `${packageDirName}-extract`).toString();
        await this.#fs.removeTree(tmpExtractDir);
        await this.#fs.mkdirRecursive(tmpExtractDir);
        const versionMeta = packument.versions?.[version];
        const tarball = versionMeta?.dist?.tarball;
        if (!tarball) throw new Error(`Package '${packageId}' has no dist.tarball`);
        const tarballBytes = await fetchBytes(tarball);
        // Verify tarball integrity before extracting to prevent supply-chain attacks.
        verifyTarballIntegrity(
          tarballBytes,
          versionMeta.dist.integrity as string | undefined,
          versionMeta.dist.shasum as string | undefined,
          packageId,
        );
        await this.#fs.writeFile(tmpArchivePath, tarballBytes);
        try {
          await extractArchive(tmpArchivePath, tmpExtractDir);
        } catch (err) {
          // Clean up partial extraction so a retry doesn't see corrupt state.
          await this.#fs.removeTree(tmpExtractDir).catch(() => {});
          await this.#fs.unlink(tmpArchivePath).catch(() => {});
          throw err;
        }
        await this.#fs.unlink(tmpArchivePath);
        if (await this.#exists(packageBaseDir)) await this.#fs.removeTree(packageBaseDir);
        await this.#fs.rename(tmpExtractDir, packageBaseDir);
        const pkgJson = await this.#readJson(join(packageDir, 'package.json').toString());
        const entrypoints = await computeEntrypoints(packageDir, pkgJson, this.#fs);
        const dependencies: Record<string, string> = {};
        for (const [depName, depRange] of Object.entries(pkgJson.dependencies ?? {})) {
          const depId = await this.resolveAndInstall(depName, String(depRange));
          if (depId) dependencies[depName] = depId;
        }
        for (const [depName, depRange] of Object.entries(pkgJson.optionalDependencies ?? {})) {
          const depId = await this.resolveAndInstall(depName, String(depRange), true);
          if (depId) dependencies[depName] = depId;
        }
        for (const depName of Object.keys(pkgJson.peerDependencies ?? {})) {
          this.warnings.push(
            `peer dependency not installed automatically: ${pkgJson.name} -> ${depName}`,
          );
        }
        const record: PackageMapEntry = {
          name,
          version,
          dir: `.fino/packages/${packageDirName}/package`,
          entrypoints,
          dependencies,
        };
        this.packageCache.set(packageId, record);
        return packageId;
      } finally {
        this.#inProgress.delete(packageId);
      }
    } catch (error) {
      if (optional) {
        const message = error instanceof Error ? error.message : String(error);
        this.warnings.push(
          `optional dependency failed: ${name}${range ? '@' + range : ''} (${message})`,
        );
        return null;
      }
      throw error;
    }
  }

  /** Execute a full project install and write `.fino/package-map.json`. */
  async install(packageSpecs: string[] = []): Promise<void> {
    const { pkgJson, roots, optionalRoots, explicitRequests } =
      await this.buildInstallPlan(packageSpecs);
    await this.#fs.mkdirRecursive(join(this.root, '.fino', 'packages'));
    await this.#fs.mkdirRecursive(join(this.root, '.fino', 'tmp'));
    const rootDependencies: Record<string, string> = {};
    for (const [name, rangeValue] of Object.entries(roots)) {
      const packageId = await this.resolveAndInstall(
        name,
        String(rangeValue),
        optionalRoots.has(name),
      );
      if (packageId) rootDependencies[name] = packageId;
    }
    if (explicitRequests.size > 0) {
      const dependencies = { ...(pkgJson.dependencies ?? {}) };
      for (const [name, requestedRange] of explicitRequests.entries()) {
        if (requestedRange == null) {
          const packageId = rootDependencies[name];
          if (packageId) dependencies[name] = packageId.slice(name.length + 1);
        } else {
          dependencies[name] = requestedRange;
        }
      }
      pkgJson.dependencies = dependencies;
      await this.#writeJson(join(this.root, 'package.json').toString(), pkgJson);
    }
    await writePackageMap(
      this.root,
      {
        version: PACKAGE_MAP_VERSION,
        root: this.root,
        registry: this.registry,
        rootDependencies,
        packages: Object.fromEntries(this.packageCache.entries()),
      },
      this.#fs,
    );
    if (this.warnings.length > 0) {
      for (const warning of this.warnings) console.warn(warning);
    }
  }
}

/**
 * Install a project's dependencies and write the Fino package map.
 *
 * This is the entry point behind `fino install`. It operates on the current
 * working directory as the project root. Each entry in `packageSpecs` is a
 * bare name (`left-pad`, `@scope/util`) or a `name@range` spec (`left-pad@^1.3`,
 * `@scope/util@latest`); when any specs are given they are merged into the root
 * `package.json`'s `dependencies` (creating a minimal `package.json` if none
 * exists) before resolution. When `packageSpecs` is empty an existing
 * `package.json` is required, and the union of its `dependencies`,
 * `devDependencies`, and `optionalDependencies` is installed.
 *
 * Resolution walks the dependency graph transitively, downloading and
 * integrity-checking each tarball and extracting it under `.fino/packages`.
 * Newly requested packages are pinned back into `package.json`: a spec given
 * without a range is rewritten to the exact resolved version, while an explicit
 * range is preserved as written. On completion the flat resolution graph is
 * serialized to `.fino/package-map.json` (schema `version: 1`, with the
 * registry, top-level `rootDependencies`, and every installed `packages`
 * record) for the loader to consume.
 *
 * Required-dependency failures propagate: network errors, missing
 * `dist.tarball`, unmatched semver ranges, and integrity mismatches all throw.
 * Optional-dependency and unsatisfiable-optional failures are collected as
 * warnings and printed via `console.warn` at the end rather than aborting the
 * install; peer dependencies are likewise only warned about, never installed.
 *
 * ```ts no_run
 *   import { installPackages } from 'internal:package_manager';
 *
 *   // From a project directory, add and install two packages.
 *   await installPackages(['left-pad@^1.3.0', '@scope/util']);
 *   // .fino/package-map.json and .fino/packages/* now exist; package.json
 *   // has left-pad pinned to its resolved range and @scope/util to a version.
 * ```
 *
 * @internal
 */
export async function installPackages(packageSpecs: string[] = []): Promise<void> {
  const installer = new PackageInstaller();
  await installer.install(packageSpecs);
}
