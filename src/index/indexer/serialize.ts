import type { IndexAccumulator, SerializedProjectIndex } from "./types.js";

export function serializeAccumulator(
  accumulator: IndexAccumulator,
  projectPath: string
): SerializedProjectIndex {
  return {
    projectPath,
    symbols: [...accumulator.symbols],
    edges: accumulator.edges,
    fileImports: accumulator.fileImports,
    files: [...accumulator.files],
    warnings: accumulator.warnings,
    prodErrors: accumulator.prodErrors,
    modules: [...accumulator.modules],
  };
}

export function isIndexAccumulator(
  result: SerializedProjectIndex | IndexAccumulator
): result is IndexAccumulator {
  return result.symbols instanceof Map;
}

export function toSerializedProjectIndex(
  result: SerializedProjectIndex | IndexAccumulator,
  projectPath = ""
): SerializedProjectIndex {
  return isIndexAccumulator(result)
    ? serializeAccumulator(result, projectPath)
    : result;
}
