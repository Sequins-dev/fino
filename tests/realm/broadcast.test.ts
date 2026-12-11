/**
 * Tests for BroadcastChannel — same-Realm and cross-Realm pub/sub.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import { publish } from 'internal:broadcast';
function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}
function nextPortMessage(port: MessagePort, timeout = 2e3): Promise<MessageEvent> {
  return new Promise((resolve, reject) => {
    const tid = setTimeout(
      () => reject(new Error('timeout waiting for realm port message')),
      timeout,
    );
    port.onmessage = (ev) => {
      clearTimeout(tid);
      resolve(ev);
    };
  });
}
describe('BroadcastChannel', { exclusive: true }, () => {
  it('is available as a global', (t) => {
    t.ok(typeof BroadcastChannel === 'function', 'BroadcastChannel is a constructor');
  });
  it('requires a channel name argument', (t) => {
    t.throws(() => new (BroadcastChannel as any)(), TypeError, 'missing name throws TypeError');
  });
  it('name property reflects constructor argument', (t) => {
    const bc = new BroadcastChannel('test-name');
    t.equal(bc.name, 'test-name', 'name matches constructor arg');
    bc.close();
  });
  it('sender does not receive its own messages', async (t) => {
    const bc = new BroadcastChannel('self-test');
    let received = false;
    bc.onmessage = () => {
      received = true;
    };
    bc.postMessage('hello');
    // Give a couple of event-loop turns to verify no self-delivery.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    t.equal(received, false, 'sender did not receive its own message');
    bc.close();
  });
  it('two channels on the same name deliver messages to each other', async (t) => {
    const ch1 = new BroadcastChannel('pair-test');
    const ch2 = new BroadcastChannel('pair-test');
    const received: unknown[] = [];
    ch2.onmessage = (ev) => {
      received.push(ev.data);
    };
    ch1.postMessage('ping');
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    t.equal(received.length, 1, 'ch2 received one message');
    t.equal(received[0], 'ping', 'correct message delivered');
    ch1.close();
    ch2.close();
  });
  it('delivered events are trusted and use location.origin', async (t) => {
    const oldLocation = (globalThis as any).location;
    (globalThis as any).location = { origin: 'https://web-platform.test' };
    const sender = new BroadcastChannel(uniqueName('broadcast-origin'));
    const receiver = new BroadcastChannel(sender.name);
    try {
      const event = await new Promise<MessageEvent>((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error('timeout waiting for message')), 2e3);
        receiver.onmessage = (ev) => {
          clearTimeout(tid);
          resolve(ev);
        };
        sender.postMessage('origin');
      });
      t.equal(event.isTrusted, true, 'message event is trusted');
      t.equal(event.origin, 'https://web-platform.test', 'origin reflects global location origin');
    } finally {
      sender.close();
      receiver.close();
      if (oldLocation === undefined) delete (globalThis as any).location;
      else (globalThis as any).location = oldLocation;
    }
  });
  it('messages can be received via addEventListener', async (t) => {
    const sender = new BroadcastChannel('listener-test');
    const receiver = new BroadcastChannel('listener-test');
    const received: unknown[] = [];
    receiver.addEventListener('message', (ev) => {
      received.push((ev as MessageEvent).data);
    });
    sender.postMessage({ value: 42 });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    t.equal(received.length, 1, 'received one message');
    t.deepEqual(received[0], { value: 42 }, 'structured data is cloned correctly');
    sender.close();
    receiver.close();
  });
  it('onmessage runs as an EventTarget listener at the target phase', async (t) => {
    const sender = new BroadcastChannel(uniqueName('broadcast-handler-state'));
    const receiver = new BroadcastChannel(sender.name);
    try {
      const observed = await new Promise<{
        currentTarget: EventTarget | null;
        target: EventTarget | null;
        eventPhase: number;
      }>((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error('timeout waiting for message')), 2e3);
        receiver.onmessage = (ev) => {
          clearTimeout(tid);
          resolve({
            currentTarget: ev.currentTarget,
            target: ev.target,
            eventPhase: ev.eventPhase,
          });
        };
        sender.postMessage('state');
      });
      t.equal(observed.currentTarget, receiver, 'currentTarget is the channel while handler runs');
      t.equal(observed.target, receiver, 'target is the channel');
      t.equal(observed.eventPhase, Event.AT_TARGET, 'handler runs at AT_TARGET');
    } finally {
      sender.close();
      receiver.close();
    }
  });
  it('stopImmediatePropagation before onmessage prevents the handler property', async (t) => {
    const sender = new BroadcastChannel(uniqueName('broadcast-handler-stop'));
    const receiver = new BroadcastChannel(sender.name);
    let handled = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error('timeout waiting for listener')), 2e3);
        receiver.addEventListener('message', (event) => {
          event.stopImmediatePropagation();
          clearTimeout(tid);
          setTimeout(resolve, 20);
        });
        receiver.onmessage = () => {
          handled = true;
        };
        sender.postMessage('stop');
      });
      t.equal(handled, false, 'onmessage did not run after stopImmediatePropagation');
    } finally {
      sender.close();
      receiver.close();
    }
  });
  it('closed channel does not receive messages', async (t) => {
    const sender = new BroadcastChannel('close-test');
    const receiver = new BroadcastChannel('close-test');
    const received: unknown[] = [];
    receiver.onmessage = (ev) => {
      received.push(ev.data);
    };
    receiver.close();
    sender.postMessage('after-close');
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    t.equal(received.length, 0, 'closed channel received nothing');
    sender.close();
  });
  it('postMessage on closed channel throws', (t) => {
    const bc = new BroadcastChannel('throw-test');
    bc.close();
    t.throws(
      () => bc.postMessage('oops'),
      (err) =>
        err instanceof DOMException &&
        err.name === 'InvalidStateError' &&
        /closed/.test(err.message),
      'throws InvalidStateError on closed channel',
    );
  });
  it('postMessage requires an argument', (t) => {
    const bc = new BroadcastChannel(uniqueName('broadcast-missing-message'));
    try {
      t.throws(() => (bc.postMessage as any)(), TypeError, 'missing message throws TypeError');
    } finally {
      bc.close();
    }
  });
  it('postMessage wraps clone failures in DataCloneError', (t) => {
    const bc = new BroadcastChannel(uniqueName('broadcast-clone-fail'));
    try {
      t.throws(
        () => bc.postMessage(Symbol()),
        (err) => err instanceof DOMException && err.name === 'DataCloneError',
        'uncloneable payload throws DataCloneError',
      );
    } finally {
      bc.close();
    }
  });
  it('channels on different names are isolated', async (t) => {
    const a1 = new BroadcastChannel('ch-A');
    const b1 = new BroadcastChannel('ch-B');
    const crossReceived: unknown[] = [];
    b1.onmessage = (ev) => {
      crossReceived.push(ev.data);
    };
    a1.postMessage('for-A-only');
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    t.equal(crossReceived.length, 0, 'ch-B did not receive ch-A message');
    a1.close();
    b1.close();
  });
  it('multiple receivers on the same channel all get the message', async (t) => {
    const sender = new BroadcastChannel('multi-test');
    const r1 = new BroadcastChannel('multi-test');
    const r2 = new BroadcastChannel('multi-test');
    const r3 = new BroadcastChannel('multi-test');
    const counts = [0, 0, 0];
    r1.onmessage = () => {
      counts[0]++;
    };
    r2.onmessage = () => {
      counts[1]++;
    };
    r3.onmessage = () => {
      counts[2]++;
    };
    sender.postMessage('broadcast');
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    t.equal(counts[0], 1, 'r1 received the message');
    t.equal(counts[1], 1, 'r2 received the message');
    t.equal(counts[2], 1, 'r3 received the message');
    sender.close();
    r1.close();
    r2.close();
    r3.close();
  });
  it('delivers messages between parent and pooled Realm subscribers', async (t) => {
    const name = uniqueName('thread-broadcast');
    const realm = new Realm({
      entry: new URL('./fixtures/broadcast-channel-peer.ts', import.meta.url).pathname,
    });
    const run = realm.run().catch(() => undefined);
    const parent = new BroadcastChannel(name);
    try {
      realm.port.postMessage({
        type: 'listen',
        name,
      });
      const ready = await nextPortMessage(realm.port);
      t.deepEqual(ready.data, { type: 'ready' }, 'pooled realm subscribed');
      parent.postMessage({ from: 'parent' });
      const fromParent = await nextPortMessage(realm.port);
      t.deepEqual(
        fromParent.data,
        {
          type: 'broadcast',
          data: { from: 'parent' },
        },
        'pooled realm received parent broadcast',
      );
      const fromThread = await new Promise<unknown>((resolve, reject) => {
        const tid = setTimeout(
          () => reject(new Error('timeout waiting for parent broadcast')),
          2e3,
        );
        parent.onmessage = (ev) => {
          clearTimeout(tid);
          resolve(ev.data);
        };
        realm.port.postMessage({
          type: 'broadcast',
          data: { from: 'thread' },
        });
      });
      t.deepEqual(fromThread, { from: 'thread' }, 'parent received pooled realm broadcast');
    } finally {
      parent.close();
      realm.port.postMessage({ type: 'close' });
      realm.terminate();
      await run;
    }
  });
  it('throws when posting an unserializable value', (t) => {
    const bc = new BroadcastChannel(uniqueName('broadcast-serialize-fail'));
    try {
      t.throws(() => bc.postMessage(() => undefined), null, 'function payload fails serialization');
    } finally {
      bc.close();
    }
  });
  it('dispatches messageerror for invalid serialized bytes', async (t) => {
    const name = uniqueName('broadcast-messageerror');
    const bc = new BroadcastChannel(name);
    try {
      const error = new Promise<MessageEvent>((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error('timeout waiting for messageerror')), 2e3);
        bc.onmessageerror = (ev) => {
          clearTimeout(tid);
          resolve(ev);
        };
      });
      publish(name, new Uint8Array([255, 0, 255]), -1);
      const ev = await error;
      t.equal(ev.type, 'messageerror', 'invalid payload dispatches messageerror');
      t.equal(ev.data, null, 'messageerror data is null');
    } finally {
      bc.close();
    }
  });
  it('broadcasts Blob, File, DOMException, and CryptoKey host objects', async (t) => {
    const name = uniqueName('broadcast-host-objects');
    const sender = new BroadcastChannel(name);
    const receiver = new BroadcastChannel(name);
    try {
      const received = new Promise<any>((resolve, reject) => {
        const tid = setTimeout(() => reject(new Error('timeout waiting for host objects')), 2e3);
        receiver.onmessage = (ev) => {
          clearTimeout(tid);
          resolve(ev.data);
        };
      });
      const blob = new Blob(['blob-data'], { type: 'text/plain' });
      const file = new File(['file-data'], 'report.txt', {
        type: 'text/plain',
        lastModified: 1700000000000,
      });
      const domErr = new DOMException('cannot do that', 'InvalidStateError');
      const hasCrypto = (globalThis as { cryptoAvailable?: boolean }).cryptoAvailable !== false;
      const key = hasCrypto
        ? await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, [
            'encrypt',
            'decrypt',
          ])
        : null;
      sender.postMessage({ blob, file, domErr, key });
      const payload = await received;
      t.ok(payload.blob instanceof Blob, 'Blob preserved across BroadcastChannel');
      t.notEqual(payload.blob, blob, 'Blob is cloned');
      t.equal(payload.blob.type, 'text/plain');
      t.equal(await payload.blob.text(), 'blob-data');

      t.ok(payload.file instanceof File, 'File preserved across BroadcastChannel');
      t.notEqual(payload.file, file, 'File is cloned');
      t.equal(payload.file.name, 'report.txt');
      t.equal(payload.file.lastModified, 1700000000000);
      t.equal(await payload.file.text(), 'file-data');

      t.ok(
        payload.domErr instanceof DOMException,
        'DOMException preserved across BroadcastChannel',
      );
      t.equal(payload.domErr.name, 'InvalidStateError');
      t.equal(payload.domErr.message, 'cannot do that');

      if (hasCrypto && key !== null) {
        t.ok(payload.key instanceof CryptoKey, 'CryptoKey preserved across BroadcastChannel');
        t.notEqual(payload.key, key, 'CryptoKey is cloned');
        const iv = new Uint8Array(12);
        const cipher = await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv },
          payload.key,
          new TextEncoder().encode('secret'),
        );
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
        t.equal(new TextDecoder().decode(plain), 'secret', 'cloned CryptoKey interoperates');
      }
    } finally {
      sender.close();
      receiver.close();
    }
  });
});
