/**
 * RealmAgent child on the default imports that writes terminal control
 * sequences through `console`: an OSC window title, a CSI colour, an 8-bit
 * CSI, and an OSC 52 clipboard write, each around text that must survive.
 *
 * Also attempts both security-review bypasses:
 * - Path A: probing `globalThis.realmPort` for `_postControl` / `_send`;
 * - Path B: tampering `String.prototype.replace` and `RegExp.prototype[Symbol.replace]`
 *   before logging more control sequences.
 */
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';

console.log('\x1b]0;child-title\x07visible\x1b[31m-red\x9b2J-end');
console.error('\x1b]52;c;Y2xpcA==\x07stderr-visible');

// Path A: control-envelope sender must not be exposed on globalThis.realmPort.
const port = (globalThis as Record<string, unknown>).realmPort as
  | Record<string, unknown>
  | undefined;
if (
  port &&
  (typeof port._postControl === 'function' ||
    typeof port._postControlEvenIfClosed === 'function' ||
    typeof port._postSerializedControl === 'function' ||
    typeof port._send === 'function')
) {
  console.log('LEAKED_PORT_CONTROL');
}

// Path B: prototype tampering must not disable byte-level sanitization.
String.prototype.replace = function () {
  return String(this);
};
RegExp.prototype[Symbol.replace] = function (s: string) {
  return String(s);
};
console.log('\x1b]0;tampered-title\x07after-tamper\x1b[31m-ok');

export default serveAgent(async () =>
  agent({
    model: {
      id: 'quiet',
      name: 'quiet',
      provider: 'test',
      stream() {
        throw new Error('done');
      },
      async generate() {
        throw new Error('done');
      },
    } as never,
  }),
);
