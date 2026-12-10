/**
 * internal:llm/errors — why a model cannot be loaded.
 *
 * Two kinds of failure are kept apart because they call for different
 * responses. A {@link ModelFileError} means the model's files are missing or
 * malformed: the files need fixing. An {@link UnsupportedModelError} means the
 * files are fine but describe something this runtime does not implement, and
 * its `missing` field names exactly what, so a caller can report it or choose
 * another engine. Neither is ever downgraded to a warning: a model that might
 * compute the wrong thing does not load.
 *
 * @internal
 */

/** What a {@link ModelFileError} found wrong. */
export type ModelFileErrorCode =
  /** A required file is absent. */
  | 'missing'
  /** A file is not UTF-8 JSON, or names a member twice. */
  | 'syntax'
  /** A file is JSON of the wrong shape. */
  | 'structure'
  /** A file exceeds the size this reader accepts. */
  | 'limit';

/** A model's files are missing or malformed. */
export class ModelFileError extends Error {
  /** Which rule the files broke. */
  readonly code: ModelFileErrorCode;
  /** The model-relative file name at fault. */
  readonly file: string;

  constructor(code: ModelFileErrorCode, file: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ModelFileError';
    this.code = code;
    this.file = file;
  }
}

/** The piece of a model that this runtime does not implement. */
export type MissingPiece =
  /** No architecture entry matches; `name` is the `model_type`, class, or GGUF architecture. */
  | { readonly kind: 'architecture'; readonly name: string }
  /** The model needs custom Python code (`auto_map`); `name` is the class it names. */
  | { readonly kind: 'remote-code'; readonly name: string }
  /** A configuration key that changes the computation and is not implemented. */
  | { readonly kind: 'config-key'; readonly name: string }
  /** A known configuration key with a value that is not implemented. */
  | { readonly kind: 'config-value'; readonly name: string; readonly value: unknown }
  /** An input or output modality tower, such as `vision_config`. */
  | { readonly kind: 'modality'; readonly name: string }
  /** A tokenizer model or component, such as `Unigram`. */
  | { readonly kind: 'tokenizer'; readonly name: string }
  /** A weight storage format, such as PyTorch pickles or an adapter without a base model. */
  | { readonly kind: 'weights'; readonly name: string }
  /** A tensor dtype. */
  | { readonly kind: 'dtype'; readonly name: string }
  /** A quantization scheme or block type. */
  | { readonly kind: 'quantization'; readonly name: string };

/** A model is well formed but uses something this runtime does not implement. */
export class UnsupportedModelError extends Error {
  /** Exactly what is not implemented. */
  readonly missing: MissingPiece;
  /** The model it was found in: a path or `repo@commit`. */
  readonly model: string;

  constructor(model: string, missing: MissingPiece, detail: string, options?: ErrorOptions) {
    super(`${model}: ${detail}`, options);
    this.name = 'UnsupportedModelError';
    this.model = model;
    this.missing = Object.freeze({ ...missing });
  }
}
