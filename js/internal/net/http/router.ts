/**
 * internal:net/http/router — generic URL pathname matcher combining an $O(1)$
 * static route `Map`, a segment radix trie for `:param` and trailing `*`
 * routes, and a precompiled `URLPattern` fallback for complex regex/optional
 * patterns.
 *
 * Registration-order precedence is strictly preserved across all three tiers:
 * every registered route receives a monotonic sequence order, and `match()`
 * always returns the earliest registered match identically to a linear scan of
 * `URLPattern.exec({ pathname })`.
 *
 * @internal
 */
import { URLPattern } from 'internal:globals/urlpattern';

/** Result of matching a pathname against a `PathMatcher<T>`. @internal */
export interface PathMatch<T> {
  /** Matched registered payload. */
  value: T;
  /** Captured named parameters (or `'0'` for wildcard captures). */
  params: Record<string, string>;
  /** Registration order index of the matched route. */
  order: number;
}

interface StaticEntry<T> {
  order: number;
  value: T;
}

interface TrieTerminal<T> {
  order: number;
  value: T;
  paramNames: string[];
}

interface ParamChild<T> {
  name: string;
  node: TrieNode<T>;
}

interface TrieNode<T> {
  literals: Map<string, TrieNode<T>> | null;
  params: ParamChild<T>[] | null;
  wildcard: TrieTerminal<T> | null;
  terminal: TrieTerminal<T> | null;
}

interface FallbackEntry<T> {
  order: number;
  pattern: URLPattern;
  value: T;
}

type SegmentSpec =
  | { kind: 'literal'; text: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard' };

function createNode<T>(): TrieNode<T> {
  return {
    literals: null,
    params: null,
    wildcard: null,
    terminal: null,
  };
}

function isSimpleIdent(name: string): boolean {
  if (name.length === 0) return false;
  const c0 = name.charCodeAt(0);
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95 || c0 === 36)) {
    return false;
  }
  for (let i = 1; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (
      !(
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95 ||
        c === 36
      )
    ) {
      return false;
    }
  }
  return true;
}

function hasPatternMeta(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    // : * ( ) { } ? + \ [ ] ^ $ |
    if (
      c === 58 ||
      c === 42 ||
      c === 40 ||
      c === 41 ||
      c === 123 ||
      c === 125 ||
      c === 63 ||
      c === 43 ||
      c === 92 ||
      c === 91 ||
      c === 93 ||
      c === 94 ||
      c === 36 ||
      c === 124
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a URLPattern pathname string into:
 * - `'static'` (exact string equality),
 * - `SegmentSpec[]` (simple leading-slash literal / `:param` / trailing `*` segments), or
 * - `null` (must fall back to `URLPattern`).
 */
function classifyPattern(path: string): 'static' | SegmentSpec[] | null {
  if (!hasPatternMeta(path)) return 'static';
  if (!path.startsWith('/')) return null;
  if (path === '/*') return [{ kind: 'wildcard' }];

  const rawSegments = path.slice(1).split('/');
  const specs: SegmentSpec[] = [];
  const seenParams = new Set<string>();
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (seg === '*') {
      // Only handle trailing wildcard segment `.../*` in the trie.
      if (i !== rawSegments.length - 1) return null;
      specs.push({ kind: 'wildcard' });
    } else if (seg.startsWith(':')) {
      const name = seg.slice(1);
      if (!isSimpleIdent(name) || seenParams.has(name)) return null;
      seenParams.add(name);
      specs.push({ kind: 'param', name });
    } else if (!hasPatternMeta(seg)) {
      specs.push({ kind: 'literal', text: seg });
    } else {
      return null;
    }
  }
  return specs;
}

/**
 * Generic URL pathname router with exact `URLPattern` registration-order
 * semantics.
 *
 * @internal
 */
export class PathMatcher<T> {
  #staticMap = new Map<string, StaticEntry<T>>();
  #root: TrieNode<T> | null = null;
  #fallbacks: FallbackEntry<T>[] = [];
  #nextOrder = 0;
  #minTrieOrder = Number.POSITIVE_INFINITY;
  #minFallbackOrder = Number.POSITIVE_INFINITY;

  /** Number of routes registered in this matcher. */
  get size(): number {
    return this.#nextOrder;
  }

  /**
   * Register `pattern` mapped to `value`.
   *
   * Pass an explicit `order` when coordinating registration precedence across
   * multiple `PathMatcher` instances; otherwise an internal monotonic counter
   * is used.
   */
  add(pattern: string, value: T, order?: number): void {
    const seq = order ?? this.#nextOrder;
    if (seq >= this.#nextOrder) this.#nextOrder = seq + 1;

    const kind = classifyPattern(pattern);
    if (kind === 'static') {
      const existing = this.#staticMap.get(pattern);
      if (existing === undefined || seq < existing.order) {
        this.#staticMap.set(pattern, { order: seq, value });
      }
      return;
    }

    if (kind !== null) {
      if (this.#root === null) this.#root = createNode<T>();
      if (seq < this.#minTrieOrder) this.#minTrieOrder = seq;
      let node = this.#root;
      const paramNames: string[] = [];
      for (let i = 0; i < kind.length; i++) {
        const seg = kind[i]!;
        if (seg.kind === 'wildcard') {
          if (node.wildcard === null || seq < node.wildcard.order) {
            node.wildcard = { order: seq, value, paramNames: [...paramNames] };
          }
          return;
        }
        if (seg.kind === 'literal') {
          if (node.literals === null) node.literals = new Map();
          let next = node.literals.get(seg.text);
          if (next === undefined) {
            next = createNode<T>();
            node.literals.set(seg.text, next);
          }
          node = next;
        } else {
          paramNames.push(seg.name);
          if (node.params === null) node.params = [];
          let child = node.params.find((c) => c.name === seg.name);
          if (child === undefined) {
            child = { name: seg.name, node: createNode<T>() };
            node.params.push(child);
          }
          node = child.node;
        }
      }
      if (node.terminal === null || seq < node.terminal.order) {
        node.terminal = { order: seq, value, paramNames };
      }
      return;
    }

    if (seq < this.#minFallbackOrder) this.#minFallbackOrder = seq;
    const entry: FallbackEntry<T> = {
      order: seq,
      pattern: new URLPattern({ pathname: pattern }),
      value,
    };
    const fb = this.#fallbacks;
    if (fb.length === 0 || fb[fb.length - 1]!.order <= seq) {
      fb.push(entry);
    } else {
      let idx = fb.length;
      while (idx > 0 && fb[idx - 1]!.order > seq) idx--;
      fb.splice(idx, 0, entry);
    }
  }

  /**
   * Return the earliest-registered route matching `pathname`, or `null`.
   */
  match(pathname: string): PathMatch<T> | null {
    let bestOrder = Number.POSITIVE_INFINITY;
    let bestValue: T | undefined;
    let bestParams: Record<string, string> | null = null;

    const staticHit = this.#staticMap.get(pathname);
    if (staticHit !== undefined) {
      bestOrder = staticHit.order;
      bestValue = staticHit.value;
      bestParams = {};
      // O(1) fast path: no trie or fallback route was registered before this static route.
      if (bestOrder < this.#minTrieOrder && bestOrder < this.#minFallbackOrder) {
        return { value: bestValue, params: bestParams, order: bestOrder };
      }
    }

    if (this.#root !== null && bestOrder > this.#minTrieOrder && pathname.startsWith('/')) {
      const paramBuf: string[] = [];
      const trieMatch = this.#matchTrie(pathname, bestOrder, paramBuf);
      if (trieMatch !== null) {
        bestOrder = trieMatch.order;
        bestValue = trieMatch.value;
        bestParams = trieMatch.params;
      }
    }

    if (this.#fallbacks.length > 0 && bestOrder > this.#minFallbackOrder) {
      for (let i = 0; i < this.#fallbacks.length; i++) {
        const fb = this.#fallbacks[i]!;
        if (fb.order >= bestOrder) break;
        const result = fb.pattern.exec({ pathname });
        if (result !== null) {
          bestOrder = fb.order;
          bestValue = fb.value;
          bestParams = { ...result.pathname.groups } as Record<string, string>;
          break;
        }
      }
    }

    if (bestParams === null) return null;
    return { value: bestValue!, params: bestParams, order: bestOrder };
  }

  /**
   * Test whether any route in this matcher matches `pathname` without
   * allocating a params object.
   */
  test(pathname: string): boolean {
    if (this.#staticMap.has(pathname)) return true;
    if (this.#root !== null && pathname.startsWith('/')) {
      if (this.#testTrie(this.#root, pathname, 1)) return true;
    }
    for (let i = 0; i < this.#fallbacks.length; i++) {
      if (this.#fallbacks[i]!.pattern.test({ pathname })) return true;
    }
    return false;
  }

  #matchTrie(pathname: string, maxOrder: number, paramBuf: string[]): PathMatch<T> | null {
    let bestOrder = maxOrder;
    let bestTerminal: TrieTerminal<T> | null = null;
    let bestParamValues: string[] | null = null;
    let bestWildcard: string | null = null;
    const len = pathname.length;

    const visit = (node: TrieNode<T>, start: number): void => {
      // Check trailing wildcard `/*` at this node: matches any remaining suffix
      // starting at `start` (including empty string for `/prefix/`).
      if (node.wildcard !== null && node.wildcard.order < bestOrder) {
        bestOrder = node.wildcard.order;
        bestTerminal = node.wildcard;
        bestParamValues = paramBuf.length > 0 ? paramBuf.slice() : null;
        bestWildcard = pathname.slice(start);
      }

      const slash = pathname.indexOf('/', start);
      const segEnd = slash < 0 ? len : slash;
      const seg = pathname.slice(start, segEnd);
      const isLast = slash < 0;

      // 1. Literal child
      if (node.literals !== null) {
        const litNode = node.literals.get(seg);
        if (litNode !== undefined) {
          if (isLast) {
            if (litNode.terminal !== null && litNode.terminal.order < bestOrder) {
              bestOrder = litNode.terminal.order;
              bestTerminal = litNode.terminal;
              bestParamValues = paramBuf.length > 0 ? paramBuf.slice() : null;
              bestWildcard = null;
            }
          } else {
            visit(litNode, slash + 1);
          }
        }
      }

      // 2. Named parameter children (`:id` matches non-empty segment `[^/]+`)
      if (node.params !== null && seg.length > 0) {
        for (let i = 0; i < node.params.length; i++) {
          const pChild = node.params[i]!;
          paramBuf.push(seg);
          if (isLast) {
            if (pChild.node.terminal !== null && pChild.node.terminal.order < bestOrder) {
              bestOrder = pChild.node.terminal.order;
              bestTerminal = pChild.node.terminal;
              bestParamValues = paramBuf.slice();
              bestWildcard = null;
            }
          } else {
            visit(pChild.node, slash + 1);
          }
          paramBuf.pop();
        }
      }
    };

    // Special-case root `/` (has no segments after leading `/`)
    if (len === 1) {
      const root = this.#root!;
      if (root.wildcard !== null && root.wildcard.order < bestOrder) {
        bestOrder = root.wildcard.order;
        bestTerminal = root.wildcard;
        bestParamValues = null;
        bestWildcard = '';
      }
      if (root.literals !== null) {
        const emptyLit = root.literals.get('');
        if (emptyLit?.terminal && emptyLit.terminal.order < bestOrder) {
          bestOrder = emptyLit.terminal.order;
          bestTerminal = emptyLit.terminal;
          bestParamValues = null;
          bestWildcard = null;
        }
      }
    } else {
      visit(this.#root!, 1);
    }

    if (bestTerminal === null) return null;
    const term = bestTerminal as TrieTerminal<T>;
    const params: Record<string, string> = {};
    if (bestParamValues !== null) {
      const names = term.paramNames;
      for (let i = 0; i < names.length; i++) {
        params[names[i]!] = bestParamValues[i]!;
      }
    }
    if (bestWildcard !== null) {
      params['0'] = bestWildcard;
    }
    return { value: term.value, params, order: term.order };
  }

  #testTrie(node: TrieNode<T>, pathname: string, start: number): boolean {
    if (node.wildcard !== null) return true;
    const len = pathname.length;
    if (len === 1 && start === 1) {
      return (
        node.literals?.get('')?.terminal !== undefined && node.literals.get('')!.terminal !== null
      );
    }
    const slash = pathname.indexOf('/', start);
    const segEnd = slash < 0 ? len : slash;
    const seg = pathname.slice(start, segEnd);
    const isLast = slash < 0;

    if (node.literals !== null) {
      const litNode = node.literals.get(seg);
      if (litNode !== undefined) {
        if (isLast ? litNode.terminal !== null : this.#testTrie(litNode, pathname, slash + 1)) {
          return true;
        }
      }
    }
    if (node.params !== null && seg.length > 0) {
      for (let i = 0; i < node.params.length; i++) {
        const pNode = node.params[i]!.node;
        if (isLast ? pNode.terminal !== null : this.#testTrie(pNode, pathname, slash + 1)) {
          return true;
        }
      }
    }
    return false;
  }
}
