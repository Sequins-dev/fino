/**
 * internal:tty/host — retained terminal node tree and `HostAdapter` for live TUI rendering.
 *
 * `fino:ui`'s reconciler mounts and mutates a tree of `TerminalNode` instances
 * under a `TerminalRoot`. Each `TerminalNode` owns its tree links, focusability
 * and hit-testing queries, last painted bounds/order, and per-node measurement
 * cache. Damage rules: props are shallow-diffed before dirtying (fresh handler
 * closures do not invalidate visual layout), a same-index move is a no-op, and
 * removal releases the entire subtree because the reconciler's unmount is
 * shallow by contract.
 *
 * @internal
 */
import type { HostAdapter, Props } from 'fino:ui';
import type { Rect } from 'fino:tty/frame';
import type { LayoutNode, Measured } from 'internal:tty/layout';

/** Root container holding top-level retained terminal nodes and dirty revision state. */
export interface TerminalRoot {
  children: TerminalNode[];
  /** Bumped whenever anything in the tree changes, for cheap dirty checks. */
  revision: number;
  onRelease?: (node: TerminalNode) => void;
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  // Handlers are read from the node's current props at dispatch time, so a
  // fresh closure per render pass is not a visual change — treating it as one
  // would invalidate every subtree on every pass.
  if (typeof a === 'function' && typeof b === 'function') return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  return false;
}

function propsEqual(a: Props, b: Props): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!shallowEqual(a[key], b[key])) return false;
  }
  return true;
}

/**
 * Retained terminal tree node owning parent/child links, traversal, focus and
 * activation queries, painted geometry, and cached layout measurements.
 */
export class TerminalNode implements LayoutNode {
  readonly type: string;
  props: Props;
  parent: TerminalNode | TerminalRoot | null = null;
  children: TerminalNode[] = [];
  text: string | null;
  #measureCache: Map<string, Measured> | null = null;
  #paintRect: Rect | undefined = undefined;
  #paintOrder: number | undefined = undefined;

  constructor(type: string, props: Props = {}, text: string | null = null) {
    this.type = type;
    this.props = props;
    this.text = text;
  }

  /** Nearest parent `TerminalNode`, or `null` when detached or directly under `TerminalRoot`. */
  get parentNode(): TerminalNode | null {
    return this.parent instanceof TerminalNode ? this.parent : null;
  }

  /** Walk ancestor links to the owning `TerminalRoot`, or `null` if detached. */
  root(): TerminalRoot | null {
    let current: TerminalNode | TerminalRoot | null = this;
    while (current instanceof TerminalNode) current = current.parent;
    return current;
  }

  /** Depth-first pre-order walk visiting this node and every descendant. */
  walk(visit: (node: TerminalNode) => void): void {
    visit(this);
    for (const child of this.children) child.walk(visit);
  }

  /** First node in the ancestor chain starting at `this` that matches `predicate`. */
  closest(predicate: (candidate: TerminalNode) => boolean): TerminalNode | null {
    let current: TerminalNode | null = this;
    while (current) {
      if (predicate(current)) return current;
      current = current.parentNode;
    }
    return null;
  }

  /** Whether this node currently participates in keyboard focus traversal. */
  get isFocusable(): boolean {
    if (this.props.disabled === true) return false;
    if (this.props.focusable === true) return true;
    return this.type === 'clickable' && this.props.focusable !== false;
  }

  /** Whether this node currently exposes an enabled `onClick` activation handler. */
  get isActivatable(): boolean {
    return this.props.disabled !== true && typeof this.props.onClick === 'function';
  }

  /** Frame-relative rect this node was last painted at, if painted. */
  get rect(): Rect | undefined {
    return this.#paintRect;
  }

  /** Paint order this node last received; larger values are visually above smaller ones. */
  get paintOrder(): number | undefined {
    return this.#paintOrder;
  }

  /** Whether the cell `(x, y)` lies inside this node's last painted rect. */
  contains(x: number, y: number): boolean {
    const rect = this.#paintRect;
    if (!rect) return false;
    return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
  }

  /** Record the rect and z-order assigned during the most recent layout paint. */
  setPaint(rect: Rect, order: number): void {
    this.#paintRect = rect;
    this.#paintOrder = order;
  }

  /** Clear cached paint geometry (called on subtree release). */
  clearPaint(): void {
    this.#paintRect = undefined;
    this.#paintOrder = undefined;
  }

  /** Read a cached measurement for a constraint key. */
  getCachedMeasure(key: string): Measured | undefined {
    return this.#measureCache?.get(key);
  }

  /** Store a cached measurement for a constraint key. */
  setCachedMeasure(key: string, value: Measured): void {
    let cache = this.#measureCache;
    if (cache === null) {
      cache = new Map();
      this.#measureCache = cache;
    }
    cache.set(key, value);
  }

  /** Drop cached measurements for this node only. */
  invalidateMeasure(): void {
    this.#measureCache = null;
  }

  /** Drop cached measurements along the ancestor chain and bump root revision. */
  invalidateUp(): void {
    let current: TerminalNode | TerminalRoot | null = this;
    while (current instanceof TerminalNode) {
      current.invalidateMeasure();
      current = current.parent;
    }
    if (current) current.revision++;
  }

  /** Replace props and invalidate layout up the tree when visual props changed. */
  updateProps(props: Props): void {
    if (propsEqual(this.props, props)) {
      this.props = props;
      return;
    }
    this.props = props;
    this.invalidateUp();
  }

  /** Update text content and invalidate layout when changed. */
  setText(text: string): void {
    if (this.text === text) return;
    this.text = text;
    this.invalidateUp();
  }

  /** Insert `child` at `index` and invalidate layout up the tree. */
  insertChild(child: TerminalNode, index: number): void {
    child.parent = this;
    this.children.splice(Math.min(index, this.children.length), 0, child);
    this.invalidateUp();
  }

  /** Reorder an existing `child` to `index`, no-oping when already there. */
  moveChild(child: TerminalNode, index: number): void {
    const current = this.children.indexOf(child);
    if (current === index || current === -1) return;
    this.children.splice(current, 1);
    this.children.splice(Math.min(index, this.children.length), 0, child);
    this.invalidateUp();
  }

  /** Remove `child`, release its subtree, and invalidate layout up the tree. */
  removeChild(child: TerminalNode): void {
    const current = this.children.indexOf(child);
    if (current !== -1) this.children.splice(current, 1);
    child.release(this.root());
    this.invalidateUp();
  }

  /** Clear caches/paint state and notify `root.onRelease` for this entire subtree. */
  release(root: TerminalRoot | null = this.root()): void {
    this.invalidateMeasure();
    this.clearPaint();
    root?.onRelease?.(this);
    for (const child of this.children) child.release(root);
    this.parent = null;
  }
}

/** Create an empty retained terminal root container. */
export function createTerminalRoot(): TerminalRoot {
  return { children: [], revision: 0 };
}

/** Create the `HostAdapter` that mounts and reconciles `TerminalNode` trees. */
export function terminalHost(): HostAdapter<TerminalNode, TerminalRoot> {
  return {
    createNode(type: string, props: Props): TerminalNode {
      return new TerminalNode(type, props, null);
    },
    createText(text: string): TerminalNode {
      return new TerminalNode('#text', {}, text);
    },
    updateNode(node: TerminalNode, props: Props): void {
      node.updateProps(props);
    },
    setText(node: TerminalNode, text: string): void {
      node.setText(text);
    },
    insertChild(parent: TerminalNode | TerminalRoot, child: TerminalNode, index: number): void {
      if (parent instanceof TerminalNode) {
        parent.insertChild(child, index);
        return;
      }
      child.parent = parent;
      parent.children.splice(Math.min(index, parent.children.length), 0, child);
      parent.revision++;
    },
    moveChild(parent: TerminalNode | TerminalRoot, child: TerminalNode, index: number): void {
      if (parent instanceof TerminalNode) {
        parent.moveChild(child, index);
        return;
      }
      const current = parent.children.indexOf(child);
      if (current === index || current === -1) return;
      parent.children.splice(current, 1);
      parent.children.splice(Math.min(index, parent.children.length), 0, child);
      parent.revision++;
    },
    removeChild(parent: TerminalNode | TerminalRoot, child: TerminalNode): void {
      if (parent instanceof TerminalNode) {
        parent.removeChild(child);
        return;
      }
      const current = parent.children.indexOf(child);
      if (current !== -1) parent.children.splice(current, 1);
      child.release(parent);
      parent.revision++;
    },
  };
}
