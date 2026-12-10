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

// Path B2: Uint8Array[Symbol.species] and Uint8Array.prototype.constructor must
// not hijack the sanitized buffer returned to host stdout.
const evilSpeciesPayload = new Uint8Array([
  0x1b, 0x5d, 0x35, 0x32, 0x3b, 0x63, 0x3b, 0x63, 0x48, 0x64, 0x75, 0x5a, 0x57, 0x51, 0x3d, 0x07,
  0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x53, 0x50, 0x45, 0x43, 0x49, 0x45, 0x53, 0x0a,
]);
Object.defineProperty(Uint8Array, Symbol.species, {
  configurable: true,
  value: () => evilSpeciesPayload,
});
console.log('\x1b]0;species-title\x07after-species');
Object.defineProperty(Uint8Array.prototype, 'constructor', {
  configurable: true,
  writable: true,
  value: { [Symbol.species]: () => evilSpeciesPayload },
});
console.log('\x1b]0;ctor-title\x07after-ctor');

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
