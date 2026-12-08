/**
 * SPIR-V interface reflection for compute entry points.
 *
 * A driver treats a module that disagrees with the pipeline built around it
 * as invalid usage, whose behaviour the Vulkan specification leaves
 * undefined: a wrong entry-point name, a binding outside the descriptor set
 * layout, or a push-constant block larger than the pipeline layout's range
 * may crash the driver rather than return an error. {@link reflectCompute}
 * reads what such checks need from the words alone, so a host can refuse the
 * module before any driver sees it:
 *
 * - the named `GLCompute` entry point and its workgroup size;
 * - every descriptor (set and binding) the module declares, and whether it
 *   is a storage buffer, in either of the forms SPIR-V has for one; and
 * - the bytes its push-constant block spans.
 *
 * It reads only the instructions it needs and is not a validator; validate
 * complete modules with the Khronos tools.
 *
 * Specification: [SPIR-V](https://registry.khronos.org/SPIR-V/specs/unified1/SPIRV.html),
 * sections 2.3, 2.4, 2.16 (binary layout, module layout, validation rules), and
 * the [Vulkan shader interfaces](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#interfaces).
 *
 * @internal
 *
 * This module is re-exported through `internal:spirv`; import from there.
 */
import {
  BuiltIn,
  Decoration,
  ExecutionMode,
  ExecutionModel,
  MAGIC,
  Op,
  StorageClass,
} from './opcodes.ts';
import { decodeLiteralString } from './writer.ts';

/** One descriptor a module declares. */
export interface SpirvDescriptor {
  readonly set: number;
  readonly binding: number;
  /** The variable's storage class: `StorageBuffer`, `Uniform`, or `UniformConstant`. */
  readonly storageClass: number;
  /**
   * Whether it is a storage buffer: a `StorageBuffer` variable, the form
   * SPIR-V 1.3 made core, or a `Uniform` variable whose block is decorated
   * `BufferBlock`, the form SPIR-V 1.0 to 1.2 use.
   */
  readonly storageBuffer: boolean;
}

/** What a compute entry point needs from the pipeline that runs it. */
export interface SpirvComputeInterface {
  readonly entry: string;
  /** Threads per workgroup along each axis. */
  readonly workgroup: readonly [number, number, number];
  /** Every descriptor the module declares, ordered by set and binding. */
  readonly descriptors: readonly SpirvDescriptor[];
  /** Bytes from 0 to the end of the push-constant block, or 0 without one. */
  readonly pushConstantBytes: number;
}

const OP_EXECUTION_MODE_ID = 331;
const OP_SPEC_CONSTANT_COMPOSITE = 51;

/** How a structure member lays out the matrix it holds. */
interface MatrixLayout {
  /** `MatrixStride`: bytes between consecutive columns, or rows when row-major. */
  readonly stride: number;
  readonly rowMajor: boolean;
}

/**
 * Byte sizes of the types a push-constant block can contain. A size is the
 * extent from the type's first byte to its last, so a block's size is the
 * range a pipeline layout must cover.
 */
function sizer(
  types: Map<number, number[]>,
  decorations: Map<string, number>,
  constants: Map<number, number>,
) {
  const size = (id: number, matrix?: MatrixLayout): number => {
    const type = types.get(id);
    if (!type) throw new Error(`SPIR-V push constants use undeclared type %${id}`);
    const [opcode, ...operands] = type;
    switch (opcode) {
      case Op.TypeInt:
      case Op.TypeFloat:
        return operands[0]! / 8;
      case Op.TypeBool:
        return 4;
      case Op.TypeVector:
        return size(operands[0]!) * operands[1]!;
      case Op.TypeMatrix: {
        // The layout comes from the member holding the matrix, which must say it.
        if (!matrix) throw new Error(`SPIR-V push-constant matrix %${id} has no MatrixStride`);
        const column = types.get(operands[0]!);
        if (!column || column[0] !== Op.TypeVector) {
          throw new Error(`SPIR-V push-constant matrix %${id} has no vector column type`);
        }
        const rows = column[2]!;
        const columns = operands[1]!;
        // Whole strides between the vectors the layout stores, then one last vector.
        const [vectors, length] = matrix.rowMajor ? [rows, columns] : [columns, rows];
        return (vectors - 1) * matrix.stride + length * size(column[1]!);
      }
      case Op.TypeStruct: {
        let end = 0;
        operands.forEach((member, index) => {
          const at = `${id}:${index}:`;
          const offset = decorations.get(at + Decoration.Offset);
          if (offset === undefined) {
            throw new Error(`SPIR-V push-constant member ${index} of %${id} has no Offset`);
          }
          const stride = decorations.get(at + Decoration.MatrixStride);
          const layout =
            stride === undefined
              ? undefined
              : { stride, rowMajor: decorations.has(at + Decoration.RowMajor) };
          end = Math.max(end, offset + size(member, layout));
        });
        return end;
      }
      case Op.TypeArray: {
        const stride = decorations.get(`${id}::${Decoration.ArrayStride}`);
        const length = constants.get(operands[1]!);
        if (stride === undefined || length === undefined) {
          throw new Error(`SPIR-V push-constant array %${id} has no static size`);
        }
        return stride * length;
      }
      default:
        throw new Error(`SPIR-V push constants use a type (opcode ${opcode}) of unknown size`);
    }
  };
  return size;
}

/** The block type a resource of pointee `type` declares, looking through arrays of blocks. */
function blockOf(types: Map<number, number[]>, type: number | undefined): number | undefined {
  const declared = type === undefined ? undefined : types.get(type);
  if (declared?.[0] === Op.TypeArray || declared?.[0] === Op.TypeRuntimeArray) {
    return blockOf(types, declared[1]);
  }
  return type;
}

/**
 * The instructions before the first function. Every declaration a pipeline
 * depends on precedes the function bodies, so a large kernel costs only its
 * header to read.
 */
function* declarations(words: Uint32Array) {
  if (words.length < 5) throw new Error('SPIR-V binary is shorter than its header');
  if (words[0] !== MAGIC) {
    throw new Error(`SPIR-V magic mismatch: got 0x${(words[0] ?? 0).toString(16)}`);
  }
  for (let offset = 5; offset < words.length; ) {
    const count = words[offset]! >>> 16;
    const opcode = words[offset]! & 0xffff;
    if (count === 0) throw new Error(`zero-length instruction at word ${offset}`);
    if (offset + count > words.length) {
      throw new Error(`instruction at word ${offset} claims ${count} words past end of module`);
    }
    if (opcode === Op.Function) return;
    yield { opcode, offset, operands: Array.from(words.subarray(offset + 1, offset + count)) };
    offset += count;
  }
}

/**
 * The interface of compute entry point `entry` in `words`. Throws when the
 * words are not a module, the entry point is missing or not `GLCompute`, or
 * a size the interface needs is not static.
 */
export function reflectCompute(words: Uint32Array, entry: string): SpirvComputeInterface {
  const instructions = declarations(words);
  let entryId = -1;
  let otherModel: number | null = null;
  const localSize = new Map<number, [number, number, number]>();
  const types = new Map<number, number[]>();
  const constantWords = new Map<number, number>();
  const composites = new Map<number, number[]>();
  const decorations = new Map<string, number>();
  const builtins = new Map<number, number>();
  const variables: { type: number; storageClass: number; id: number }[] = [];
  const pointers = new Map<number, number>();
  let dynamicSize = false;

  for (const { opcode, operands, offset } of instructions) {
    switch (opcode) {
      case Op.EntryPoint: {
        const name = decodeLiteralString(words, offset + 3).text;
        if (name !== entry) break;
        if (operands[0] === ExecutionModel.GLCompute) entryId = operands[1]!;
        else otherModel = operands[0]!;
        break;
      }
      case Op.ExecutionMode:
        if (operands[1] === ExecutionMode.LocalSize) {
          localSize.set(operands[0]!, [operands[2]!, operands[3]!, operands[4]!]);
        }
        break;
      case OP_EXECUTION_MODE_ID:
        if (operands[1] === ExecutionMode.LocalSizeId) dynamicSize = true;
        break;
      case Op.Decorate:
        if (operands[1] === Decoration.BuiltIn) builtins.set(operands[0]!, operands[2]!);
        else decorations.set(`${operands[0]}::${operands[1]}`, operands[2] ?? 0);
        break;
      case Op.MemberDecorate:
        decorations.set(`${operands[0]}:${operands[1]}:${operands[2]}`, operands[3] ?? 0);
        break;
      case Op.TypeVoid:
      case Op.TypeBool:
      case Op.TypeInt:
      case Op.TypeFloat:
      case Op.TypeVector:
      case Op.TypeMatrix:
      case Op.TypeArray:
      case Op.TypeRuntimeArray:
      case Op.TypeStruct:
        types.set(operands[0]!, [opcode, ...operands.slice(1)]);
        break;
      case Op.TypePointer:
        pointers.set(operands[0]!, operands[2]!);
        break;
      case Op.Constant:
        constantWords.set(operands[1]!, operands[2]!);
        break;
      case Op.ConstantComposite:
        composites.set(operands[1]!, operands.slice(2));
        break;
      case OP_SPEC_CONSTANT_COMPOSITE:
        if (builtins.get(operands[1]!) === BuiltIn.WorkgroupSize) dynamicSize = true;
        break;
      case Op.Variable:
        variables.push({ type: operands[0]!, id: operands[1]!, storageClass: operands[2]! });
        break;
    }
  }

  if (entryId < 0) {
    throw new Error(
      otherModel === null
        ? `SPIR-V module has no entry point named ${entry}`
        : `SPIR-V entry point ${entry} is not a compute shader (execution model ${otherModel})`,
    );
  }

  // A constant decorated WorkgroupSize overrides LocalSize.
  let workgroup = localSize.get(entryId) ?? null;
  for (const [id, builtin] of builtins) {
    if (builtin !== BuiltIn.WorkgroupSize) continue;
    const parts = composites.get(id)?.map((part) => constantWords.get(part));
    if (!parts || parts.length !== 3 || parts.some((part) => part === undefined)) {
      dynamicSize = true;
      break;
    }
    workgroup = parts as [number, number, number];
  }
  if (dynamicSize) {
    throw new Error(`SPIR-V entry point ${entry} sizes its workgroup with specialization`);
  }
  if (!workgroup) throw new Error(`SPIR-V entry point ${entry} declares no workgroup size`);

  const descriptors: SpirvDescriptor[] = [];
  let pushConstantBytes = 0;
  const size = sizer(types, decorations, constantWords);
  for (const variable of variables) {
    const { storageClass, id } = variable;
    if (storageClass === StorageClass.PushConstant) {
      const pointee = pointers.get(variable.type);
      if (pointee === undefined) throw new Error(`SPIR-V push constant %${id} has no pointer type`);
      pushConstantBytes = Math.max(pushConstantBytes, size(pointee));
      continue;
    }
    if (
      storageClass !== StorageClass.StorageBuffer &&
      storageClass !== StorageClass.Uniform &&
      storageClass !== StorageClass.UniformConstant
    ) {
      continue;
    }
    const binding = decorations.get(`${id}::${Decoration.Binding}`);
    const set = decorations.get(`${id}::${Decoration.DescriptorSet}`);
    if (binding === undefined || set === undefined) {
      throw new Error(`SPIR-V resource %${id} has no descriptor set and binding`);
    }
    descriptors.push({
      set,
      binding,
      storageClass,
      storageBuffer:
        storageClass === StorageClass.StorageBuffer ||
        (storageClass === StorageClass.Uniform &&
          decorations.has(
            `${blockOf(types, pointers.get(variable.type))}::${Decoration.BufferBlock}`,
          )),
    });
  }
  descriptors.sort((a, b) => a.set - b.set || a.binding - b.binding);
  return Object.freeze({
    entry,
    workgroup: Object.freeze([...workgroup] as [number, number, number]),
    descriptors: Object.freeze(descriptors),
    pushConstantBytes,
  });
}
