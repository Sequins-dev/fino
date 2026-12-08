/**
 * internal:value/json — JSON parsing for untrusted documents.
 *
 * `JSON.parse` keeps the last of two members with the same name and says
 * nothing, so a document can mean one thing to a parser that keeps the first
 * and another to one that keeps the last. Formats that forbid duplicate names
 * (safetensors headers, for one) need them found, and `JSON.parse` cannot
 * report them. {@link parseStrictJson} parses as usual, then walks the text
 * once to find a repeated name in any object at any depth, comparing names
 * after escapes are decoded, so `"a"` and `"a"` are the same name.
 *
 * @internal
 */

/** Why {@link parseStrictJson} refused a document. */
export class StrictJsonError extends SyntaxError {
  /** The repeated member name, when that is why. */
  readonly duplicate: string | null;

  constructor(message: string, duplicate: string | null = null) {
    super(message);
    this.name = 'StrictJsonError';
    this.duplicate = duplicate;
  }
}

/**
 * Parse `text` as JSON, refusing a document in which any object names a
 * member twice. Syntax errors are rethrown as {@link StrictJsonError}.
 */
export function parseStrictJson(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new StrictJsonError((cause as Error).message);
  }
  const duplicate = findDuplicateName(text);
  if (duplicate !== null) {
    throw new StrictJsonError(
      `an object names the member ${JSON.stringify(duplicate)} more than once`,
      duplicate,
    );
  }
  return value;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;

/** One open container: an object's names so far, or `null` for an array. */
interface Frame {
  names: Set<string> | null;
  expectingName: boolean;
}

/**
 * The first member name repeated within one object of `text`, which must
 * already be valid JSON, or `null`. Iterative, so nesting depth costs heap
 * rather than stack.
 */
export function findDuplicateName(text: string): string | null {
  const stack: Frame[] = [];
  let top: Frame | undefined;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    switch (code) {
      case QUOTE: {
        const end = stringEnd(text, i);
        if (top?.names && top.expectingName) {
          const name = JSON.parse(text.slice(i, end + 1)) as string;
          if (top.names.has(name)) return name;
          top.names.add(name);
          top.expectingName = false;
        }
        i = end;
        break;
      }
      case OPEN_OBJECT:
      case OPEN_ARRAY:
        top = { names: code === OPEN_OBJECT ? new Set() : null, expectingName: true };
        stack.push(top);
        break;
      case CLOSE_OBJECT:
      case CLOSE_ARRAY:
        stack.pop();
        top = stack[stack.length - 1];
        break;
      case COMMA:
        if (top) top.expectingName = true;
        break;
    }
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
