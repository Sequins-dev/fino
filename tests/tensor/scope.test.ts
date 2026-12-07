/**
 * Disposal scopes, independent of tensors: what a scope disposes, in what
 * order, what survives and where it goes, and that `keep` holds at any depth.
 */
import { describe, it } from 'fino:test/test';
import { DisposalScopes } from 'internal:tensor/scope';

class Resource {
  constructor(
    readonly name: string,
    readonly log: string[],
    readonly scopes: DisposalScopes<Resource>,
  ) {
    scopes.track(this);
  }
  dispose(): void {
    this.log.push(this.name);
    this.scopes.untrack(this);
  }
}

function setup() {
  const log: string[] = [];
  const scopes = new DisposalScopes<Resource>(
    (value): value is Resource => value instanceof Resource,
  );
  const make = (name: string) => new Resource(name, log, scopes);
  return { log, scopes, make };
}

describe('tensor disposal scopes', () => {
  it('disposes what it made, newest first, except what it returns', (t) => {
    const { log, scopes, make } = setup();
    const outside = make('outside');
    const result = scopes.run(() => {
      make('a');
      make('b');
      return make('c');
    });
    t.equal(result.name, 'c');
    t.deepEqual(log, ['b', 'a']);
    t.equal(scopes.depth, 0);
    outside.dispose();
  });

  it('hands survivors to the enclosing scope', (t) => {
    const { log, scopes, make } = setup();
    scopes.run(() => {
      const inner = scopes.run(() => {
        make('dropped');
        return make('survivor');
      });
      t.deepEqual(log, ['dropped']);
      t.equal(inner.name, 'survivor');
      return null;
    });
    t.deepEqual(log, ['dropped', 'survivor'], 'the outer scope disposed it');
  });

  it('keeps a kept resource out of every scope, at any depth', (t) => {
    const { log, scopes, make } = setup();
    let early!: Resource;
    let deep!: Resource;
    scopes.run(() => {
      early = scopes.keep(make('early'));
      // An inner scope finishing must not forget an outer keep.
      scopes.run(() => {
        deep = scopes.keep(make('deep'));
        make('inner');
        return null;
      });
      make('outer');
      return null;
    });
    t.deepEqual(log, ['inner', 'outer']);
    early.dispose();
    deep.dispose();
    t.deepEqual(log, ['inner', 'outer', 'early', 'deep']);
  });

  it('keeps or disposes an outer resource from inside an inner scope', (t) => {
    const { log, scopes, make } = setup();
    let kept!: Resource;
    scopes.run(() => {
      kept = make('kept');
      const gone = make('gone');
      scopes.run(() => {
        scopes.keep(kept);
        gone.dispose();
        return null;
      });
      return null;
    });
    t.deepEqual(log, ['gone'], 'neither is disposed again by the outer scope');
    kept.dispose();
  });

  it('disposes everything when the function throws', (t) => {
    const { log, scopes, make } = setup();
    t.throws(
      () =>
        scopes.run(() => {
          make('a');
          scopes.run(() => {
            make('b');
            throw new Error('boom');
          });
        }),
      /boom/,
    );
    t.deepEqual(log, ['b', 'a']);
    t.equal(scopes.depth, 0);
  });

  it('refuses an async function and disposes what it made before its first await', async (t) => {
    const { log, scopes, make } = setup();
    let pending!: Promise<unknown>;
    t.throws(
      () =>
        scopes.run(() => {
          make('a');
          pending = (async () => {
            await null;
          })();
          return pending;
        }),
      /cannot run an async function; await outside it/,
    );
    await pending;
    t.deepEqual(log, ['a']);
  });

  it('finds survivors inside arrays, plain objects, maps, and sets', (t) => {
    const { log, scopes, make } = setup();
    class Box {
      constructor(readonly held: Resource) {}
    }
    const cycle: { self?: unknown; value?: Resource } = {};
    cycle.self = cycle;
    const result = scopes.run(() => {
      cycle.value = make('cycle');
      return {
        list: [[make('nested')]],
        map: new Map([['k', make('map')]]),
        set: new Set([make('set')]),
        bare: Object.assign(Object.create(null) as object, { r: make('bare') }),
        cycle,
        box: new Box(make('boxed')),
      };
    });
    t.deepEqual(log, ['boxed'], 'a class instance is opaque');
    t.ok(result.list[0]![0] instanceof Resource);
  });

  it('stops tracking a resource disposed directly', (t) => {
    const { log, scopes, make } = setup();
    scopes.run(() => {
      make('a').dispose();
      return null;
    });
    t.deepEqual(log, ['a'], 'disposed once, not again by the scope');
  });
});
