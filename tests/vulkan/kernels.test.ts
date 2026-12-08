/**
 * The kernels the Vulkan tests dispatch are valid SPIR-V for the Vulkan
 * environment they target. A driver may accept an invalid module, and
 * another may then refuse it without saying why; `spirv-val` names the
 * defect. Set `FINO_REQUIRE_SPIRV=1` to fail rather than skip without it.
 */
import { describe, it } from 'fino:test/test';
import { env, findValidator, run, withFile } from '../kernel/tools.ts';
import { emptyProgram, heavyProgram, incrementProgram, scaleProgram } from './kernels.ts';

const validator = await findValidator();

describe('vulkan test kernels', () => {
  it('has the Khronos validator when required', (t) => {
    t.ok(validator !== null || env.FINO_REQUIRE_SPIRV !== '1', 'install spirv-val when required');
  });

  for (const program of [scaleProgram(), incrementProgram(), emptyProgram(), heavyProgram(50)]) {
    it(
      `${program.entry} validates for Vulkan 1.1`,
      { skip: validator ? false : 'no spirv-val' },
      async (t) => {
        const bytes = new Uint8Array(
          program.words.buffer,
          program.words.byteOffset,
          program.words.byteLength,
        );
        const result = await withFile('spv', bytes, (path) =>
          run(validator!, ['--target-env', 'vulkan1.1', path]),
        );
        t.equal(result.code, 0, result.output);
      },
    );
  }
});
