import { TsReactIndexer } from "../../index/indexer.js";
import type { IndexerOptions } from "../../index/indexer.js";
import { assembleDiffResult } from "./changes.js";
import { git } from "./git.js";
import {
  buildBaseSnapshotForDiff,
  buildHeadSnapshot,
  cleanupDiffWorktree,
  createDiffTemporaryDirectory,
  emitDiffProfile,
  openDiffSeedCache,
  validateDiffGitBase,
} from "./session.js";
import type { DiffResult } from "./types.js";

export const VALID_DIFF_GATES = [
  "cycles",
  "breaking_api",
  "dead_code",
  "untested_hotspots",
] as const;

export type DiffGate = (typeof VALID_DIFF_GATES)[number];

export class InvalidDiffGateError extends Error {
  readonly unknownGates: string[];

  constructor(unknownGates: string[]) {
    super(
      `unknown --fail-on gate(s): ${unknownGates.join(", ")} (valid gates: ${VALID_DIFF_GATES.join(", ")})`
    );
    this.name = "InvalidDiffGateError";
    this.unknownGates = unknownGates;
  }
}

export function validateDiffGates(gates: readonly string[]): DiffGate[] {
  const valid = new Set<string>(VALID_DIFF_GATES);
  const unknown = gates.filter((gate) => !valid.has(gate));
  if (unknown.length > 0) {
    throw new InvalidDiffGateError([...new Set(unknown)]);
  }
  return gates as DiffGate[];
}

export function runArchitecturalDiff(
  repoPath: string,
  baseRef: string,
  failOnGates: string[],
  indexerOptions: IndexerOptions = {}
): DiffResult {
  const validatedGates = validateDiffGates(failOnGates);
  const headIndexer = new TsReactIndexer(repoPath, indexerOptions);

  // Validate the git repository and base ref before paying for a full HEAD index.
  const { gitTop, headSha } = validateDiffGitBase(headIndexer.root, baseRef);

  const seed = openDiffSeedCache(headIndexer.root, headIndexer.projectId);
  if (seed) headIndexer.setProjectCache(seed);
  const headSnapshot = buildHeadSnapshot(headIndexer, seed);
  const temporary = createDiffTemporaryDirectory(seed);

  let added = false;
  try {
    git(gitTop, ["worktree", "add", "--detach", temporary, baseRef]);
    added = true;
    const baseSnapshot = buildBaseSnapshotForDiff({
      gitTop,
      temporary,
      headIndexer,
      indexerOptions,
      seed,
    });
    emitDiffProfile(baseSnapshot, headSnapshot, seed);
    return assembleDiffResult(
      {
        baseRef,
        headSha,
        root: headIndexer.root,
        gates: validatedGates,
      },
      baseSnapshot,
      headSnapshot
    );
  } finally {
    try {
      seed?.close();
    } finally {
      cleanupDiffWorktree(gitTop, temporary, added);
    }
  }
}
