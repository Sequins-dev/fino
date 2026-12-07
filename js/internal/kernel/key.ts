/**
 * internal:kernel/key — kernel identity derived from what built the kernel.
 *
 * A kernel template is a pure function of its specialization: the same spec
 * always builds the same IR. So the spec *is* the kernel's identity, and a cache
 * of compiled kernels can be keyed by it without serializing the IR.
 *
 * The key is derived from the entire spec rather than assembled from chosen
 * fields. A hand-written key that forgets a field which changes the emitted
 * code makes two different kernels share one cache entry, and whichever was
 * compiled first is silently launched for both. Deriving the key leaves no
 * field to forget. The one obligation it leaves is purity: a template must
 * read nothing but its spec.
 *
 * @internal
 */
import { canonicalText } from 'internal:value/canonical';

/**
 * Identify the kernel `template` builds from `spec`.
 *
 * `spec` must be plain data (see `internal:value/canonical`). Two specs give
 * the same key exactly when they are equal as data, whatever their key order,
 * and an absent optional field keys the same as an explicitly undefined one.
 */
export function templateKey(template: string, spec: unknown): string {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(template)) {
    throw new TypeError(`invalid kernel template name '${template}'`);
  }
  return `${template}:${canonicalText(spec)}`;
}
