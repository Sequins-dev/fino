/**
 * RealmAgent child on the default imports that writes terminal control
 * sequences through `console`: an OSC window title, a CSI colour, an 8-bit
 * CSI, and an OSC 52 clipboard write, each around text that must survive.
 */
import { agent } from 'fino:ai/agent';
import { serveAgent } from 'fino:ai/realm-agent';

console.log('\x1b]0;child-title\x07visible\x1b[31m-red\x9b2J-end');
console.error('\x1b]52;c;Y2xpcA==\x07stderr-visible');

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
