/** Kernel identity is derived from the whole template spec. */
import { describe, it } from 'fino:test/test';
import { templateKey } from 'internal:kernel/key';

describe('kernel template keys', () => {
  it('keys equal specs equally whatever their field order', (t) => {
    t.equal(
      templateKey('ew', { op: 'add', inputs: [{ dtype: 'f32' }], out: 'f32' }),
      templateKey('ew', { out: 'f32', inputs: [{ dtype: 'f32' }], op: 'add' }),
    );
  });

  it('separates specs that differ in any field, however deep', (t) => {
    const base = { op: 'add', inputs: [{ dtype: 'f32', layout: 'contiguous' }], vec: 4 };
    const variants = [
      { ...base, op: 'sub' },
      { ...base, vec: 1 },
      { ...base, inputs: [{ dtype: 'f16', layout: 'contiguous' }] },
      { ...base, inputs: [{ dtype: 'f32', layout: 'scalar' }] },
      { ...base, inputs: [base.inputs[0], base.inputs[0]] },
      { ...base, extra: false },
    ];
    const keys = new Set([base, ...variants].map((spec) => templateKey('ew', spec)));
    t.equal(keys.size, variants.length + 1, 'every variant has its own key');
  });

  it('treats an absent optional field as an undefined one', (t) => {
    t.equal(
      templateKey('reduce', { op: 'sum' }),
      templateKey('reduce', { op: 'sum', wg: undefined }),
    );
  });

  it('keeps templates in separate key spaces', (t) => {
    t.notEqual(templateKey('sum', { n: 1 }), templateKey('max', { n: 1 }));
  });

  it('distinguishes numbers a kernel would compute differently', (t) => {
    t.notEqual(templateKey('fill', { value: 0 }), templateKey('fill', { value: -0 }));
    t.notEqual(templateKey('fill', { value: NaN }), templateKey('fill', { value: null }));
  });

  it('refuses names and specs that cannot key reliably', (t) => {
    t.throws(() => templateKey('', {}), /invalid kernel template name/);
    t.throws(() => templateKey('ew:x', {}), /invalid kernel template name/);
    t.throws(() => templateKey('ew', { build: () => 0 }), /\$\.build is a function/);
    t.throws(() => templateKey('ew', { shape: new Map() }), /\$\.shape is a Map/);
  });
});
