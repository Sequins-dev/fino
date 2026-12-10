/**
 * internal:llm/files — compatibility re-export of `internal:model/files`.
 *
 * Model file discovery and lazy fetching live in `internal:model/files` so
 * non-LLM model loaders can share the same local/hub file contract.
 *
 * @internal
 */
export {
  MAX_FILES,
  MAX_JSON_BYTES,
  hubModelFiles,
  localModelFiles,
  readJson,
  readJsonObject,
  readText,
  type HubModelFilesOptions,
  type LocalModelFilesOptions,
  type ModelFileOptions,
  type ModelFiles,
  type ModelHub,
} from 'internal:model/files';
