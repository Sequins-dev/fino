/**
 * internal:value/json — JSON parsing for untrusted documents.
 *
 * `JSON.parse` has two hazards for hostile input. It keeps the last of two
 * members with the same name and says nothing, so a document can mean one
 * thing to a parser that keeps the first and another to one that keeps the
 * last. And it builds whatever the text describes: tens of millions of
 * nested or sibling containers fit in a 100 MB string, and building them
 * exhausts the heap, which V8 treats as fatal to the whole process rather
 * than as an exception.
 *
 * {@link parseStrictJson} therefore scans the text first, in one iterative
 * pass that allocates nothing per container beyond a small frame, and refuses
 * it before `JSON.parse` runs when it names a member twice in one object
 * (comparing names after escapes are decoded, so `"a"` and `"a"` are the
 * same name) or breaks a {@link JsonLimits} bound: nesting depth, containers
 * inside arrays, array length, members per object, container count, or numbers that are not
 * integer literals. A format with a fixed schema sets those bounds from it,
 * so a document is refused at the first byte that could not belong to that
 * schema, in time linear in its position.
 *
 * @internal
 */

/** Why {@link parseStrictJson} refused a document. */
export type StrictJsonReason =
  /** The text is not JSON. */
  | 'syntax'
  /** An object names a member twice. */
  | 'duplicate'
  /** Containers nest deeper than `maxDepth`. */
  | 'depth'
  /** An array holds a container though `scalarArrays` forbids it. */
  | 'nested'
  /** An array holds more than `maxArrayLength` values. */
  | 'length'
  /** The document holds more than `maxContainers` objects and arrays. */
  | 'containers'
  /** An object names more than `maxMembers` members. */
  | 'members'
  /** A number has a fraction or exponent though `integerNumbers` requires integers. */
  | 'number';

/** Why {@link parseStrictJson} refused a document. */
export class StrictJsonError extends SyntaxError {
  /** Which rule the document broke. */
  readonly reason: StrictJsonReason;
  /** The repeated member name, when that is why. */
  readonly duplicate: string | null;

  constructor(
    message: string,
    reason: StrictJsonReason = 'syntax',
    duplicate: string | null = null,
  ) {
    super(message);
    this.name = 'StrictJsonError';
    this.reason = reason;
    this.duplicate = duplicate;
  }
}

/** Bounds a document must keep, checked before it is parsed. Each is unlimited when omitted. */
export interface JsonLimits {
  /** The deepest nesting of objects and arrays; the root container is depth 1. */
  maxDepth?: number | undefined;
  /** The most objects and arrays in the whole document. */
  maxContainers?: number | undefined;
  /** The most values in any one array. */
  maxArrayLength?: number | undefined;
  /** The most members in any one object. */
  maxMembers?: number | undefined;
  /** Whether arrays may hold only strings, numbers, booleans, and null. */
  scalarArrays?: boolean | undefined;
  /** Whether every number must be an integer literal, with no fraction or exponent. */
  integerNumbers?: boolean | undefined;
}

/**
 * Parse `text` as JSON, refusing a document in which any object names a
 * member twice or that breaks `limits`. Every refusal, syntax errors
 * included, is a {@link StrictJsonError}.
 */
export function parseStrictJson(text: string, limits: JsonLimits = {}): unknown {
  scanJson(text, limits);
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new StrictJsonError((cause as Error).message);
  }
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const MINUS = 0x2d;
const DOT = 0x2e;

/** One open container: an object's names so far, or `null` for an array. */
interface Frame {
  names: Set<string> | null;
  expectingName: boolean;
  length: number;
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isNumberPart(code: number): boolean {
  return (
    isDigit(code) ||
    code === MINUS ||
    code === 0x2b ||
    code === DOT ||
    code === 0x65 ||
    code === 0x45
  );
}

function isLetter(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

/**
 * Check `text` against `limits` and for repeated member names, without
 * building it. Iterative, so nesting costs a frame on the heap rather than
 * the stack, and it stops at the first violation. It does not fully check
 * syntax: text it passes may still be refused by `JSON.parse`.
 */
export function scanJson(text: string, limits: JsonLimits = {}): void {
  const maxDepth = limits.maxDepth ?? Infinity;
  const maxContainers = limits.maxContainers ?? Infinity;
  const maxArrayLength = limits.maxArrayLength ?? Infinity;
  const maxMembers = limits.maxMembers ?? Infinity;
  const scalarArrays = limits.scalarArrays === true;
  const integerNumbers = limits.integerNumbers === true;
  const stack: Frame[] = [];
  let top: Frame | undefined;
  let containers = 0;

  /** Count a value starting at `at` in the innermost array. */
  const element = (at: number) => {
    if (top && top.names === null && ++top.length > maxArrayLength) {
      throw new StrictJsonError(
        `an array at byte ${at} holds more than ${maxArrayLength} values`,
        'length',
      );
    }
  };

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === QUOTE) {
      const end = stringEnd(text, i);
      if (top?.names && top.expectingName) {
        let name: string;
        try {
          name = JSON.parse(text.slice(i, end + 1)) as string;
        } catch (cause) {
          throw new StrictJsonError(`a malformed name at byte ${i}: ${(cause as Error).message}`);
        }
        if (top.names.has(name)) {
          throw new StrictJsonError(
            `an object names the member ${JSON.stringify(name)} more than once`,
            'duplicate',
            name,
          );
        }
        if (top.names.size >= maxMembers) {
          throw new StrictJsonError(
            `an object at byte ${i} names more than ${maxMembers} members`,
            'members',
          );
        }
        top.names.add(name);
        top.expectingName = false;
      } else {
        element(i);
      }
      i = end;
    } else if (code === OPEN_OBJECT || code === OPEN_ARRAY) {
      if (scalarArrays && top?.names === null) {
        throw new StrictJsonError(`an array holds a container at byte ${i}`, 'nested');
      }
      element(i);
      if (++containers > maxContainers) {
        throw new StrictJsonError(
          `the document holds more than ${maxContainers} objects and arrays`,
          'containers',
        );
      }
      if (stack.length + 1 > maxDepth) {
        throw new StrictJsonError(`containers nest deeper than ${maxDepth} at byte ${i}`, 'depth');
      }
      top = {
        names: code === OPEN_OBJECT ? new Set() : null,
        expectingName: true,
        length: 0,
      };
      stack.push(top);
    } else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
      if (stack.pop() === undefined) {
        throw new StrictJsonError(`an unmatched ${text[i]} at byte ${i}`);
      }
      top = stack[stack.length - 1];
    } else if (code === COMMA) {
      if (top) top.expectingName = true;
    } else if (isDigit(code) || code === MINUS) {
      let end = i;
      let integer = true;
      while (end < text.length && isNumberPart(text.charCodeAt(end))) {
        const part = text.charCodeAt(end);
        if (part === DOT || part === 0x65 || part === 0x45) integer = false;
        end++;
      }
      if (integerNumbers && !integer) {
        throw new StrictJsonError(
          `the number ${text.slice(i, end)} at byte ${i} is not an integer literal`,
          'number',
        );
      }
      element(i);
      i = end - 1;
    } else if (isLetter(code)) {
      let end = i;
      while (end < text.length && isLetter(text.charCodeAt(end))) end++;
      element(i);
      i = end - 1;
    }
  }
}

/**
 * The first member name repeated within one object of `text`, or `null`.
 * Iterative, so nesting depth costs heap rather than stack.
 */
export function findDuplicateName(text: string): string | null {
  try {
    scanJson(text);
  } catch (error) {
    if (error instanceof StrictJsonError && error.reason === 'duplicate') return error.duplicate;
    if (error instanceof StrictJsonError && error.reason === 'syntax') return null;
    throw error;
  }
  return null;
}

/** The index of the quote closing the string that opens at `start`. */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === BACKSLASH) i++;
    else if (code === QUOTE) return i;
  }
  throw new StrictJsonError('unterminated string');
}
