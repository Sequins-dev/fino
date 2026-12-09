/**
 * internal:tty/sanitize — strip terminal control sequences from text.
 *
 * Output from an untrusted source must not drive the terminal it reaches: an
 * escape sequence can retitle the window, rewrite earlier lines, plant
 * clipboard contents (OSC 52), or emit hyperlinks that disguise their target.
 * `stripTerminalControls()` removes every ECMA-48 control sequence and string
 * (CSI, OSC, DCS, SOS, PM, APC, and other escapes, in 7-bit and 8-bit form)
 * and every other C0 and C1 control character, keeping tab and newline, so
 * only printable text remains.
 *
 * ```ts no_run
 * import { stripTerminalControls } from 'internal:tty/sanitize';
 *
 * stripTerminalControls('\x1b]0;title\x07ok\x1b[31m!'); // 'ok!'
 * ```
 *
 * @internal
 */

// Alternatives, in order: CSI (7- and 8-bit); OSC, terminated by BEL or ST,
// or running to the end; DCS, SOS, PM, and APC strings; any other escape with
// its intermediate and final bytes (or a lone ESC); any other C0 or C1
// control except tab and newline.
const CONTROL =
  // eslint-disable-next-line no-control-regex
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Remove terminal control sequences and control characters from `text`,
 * keeping tab and newline.
 *
 * @internal
 */
export function stripTerminalControls(text: string): string {
  return text.replace(CONTROL, '');
}
