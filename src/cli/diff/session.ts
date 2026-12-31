import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ReadOnlyProjectCacheStore, resolveDbPaths } from "../../cache/store.js";
import { TsReactIndexer } from "../../index/indexer.js";
import type { IndexerOptions } from "../../index/indexer.js";
import type { IndexSnapshot } from "../../index/types.js";
import { toPosix } from "../../util/paths.js";
import { git } from "./git.js";
import { assertTrackedConfigsDiscovered, prepareBaseWorktree } from "./worktree.js";

export function validateDiffGitBase(
  root: string,
  baseRef: string
): { gitTop: string; headSha: string } {
  const gitTop = fs.realpathSync(git(root, ["rev-parse", "--show-toplevel"]));
  const headSha = git(gitTop, ["rev-parse", "HEAD"]);
  git(gitTop, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  return { gitTop, headSha };
}

export function openDiffSeedCache(
  root: string,
  projectId: string
): ReadOnlyProjectCacheStore | null {
  const seedPath = resolveDbPaths(root, projectId, process.env.TSRAY_DB).workingPath;
  return process.env.TSRAY_DIFF_SEED !== "0" && seedPath !== ":memory:"
    ? new ReadOnlyProjectCacheStore(seedPath)
    : null;
}

export function buildHeadSnapshot(
  indexer: TsReactIndexer,
  seed: ReadOnlyProjectCacheStore | null
): IndexSnapshot {
  try {
    return indexer.buildIndex({ fullDiagnostics: true });
  } catch (error) {
    seed?.close();
    throw error;
  }
}

export function createDiffTemporaryDirectory(
  seed: ReadOnlyProjectCacheStore | null
): string {
  try {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-diff-"));
    fs.rmdirSync(temporary);
    return temporary;
  } catch (error) {
    seed?.close();
    throw error;
  }
}

export function normalizeBaseIndexerOptions(
  headRoot: string,
  indexerOptions: IndexerOptions
): IndexerOptions {
  const baseOptions: IndexerOptions = { ...indexerOptions };
  if (baseOptions.tsconfig && path.isAbsolute(baseOptions.tsconfig)) {
    const relativeConfig = path.relative(headRoot, baseOptions.tsconfig);
    if (!relativeConfig.startsWith("..")) baseOptions.tsconfig = relativeConfig;
  }
  return baseOptions;
}

export function buildBaseSnapshotForDiff(input: {
  gitTop: string;
  temporary: string;
  headIndexer: TsReactIndexer;
  indexerOptions: IndexerOptions;
  seed: ReadOnlyProjectCacheStore | null;
}): IndexSnapshot {
  const relative = toPosix(path.relative(input.gitTop, input.headIndexer.root));
  const baseTarget = path.join(input.temporary, relative);
  prepareBaseWorktree(input.gitTop, input.temporary, baseTarget);
  const baseOptions = normalizeBaseIndexerOptions(
    input.headIndexer.root,
    input.indexerOptions
  );
  const baseIndexer = new TsReactIndexer(baseTarget, baseOptions);
  if (input.seed) baseIndexer.setProjectCache(input.seed);
  const baseSnapshot = baseIndexer.buildIndex({ fullDiagnostics: true });
  assertTrackedConfigsDiscovered(input.temporary, baseTarget, baseSnapshot.tsconfigPaths, {
    workspace: baseIndexer.workspace,
    exclude: baseIndexer.config.exclude,
    includeTestConfigs: baseIndexer.config.includeTestConfigs,
    workspaceScope: baseIndexer.workspaceScope,
  });
  return baseSnapshot;
}

export function emitDiffProfile(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot,
  seed: ReadOnlyProjectCacheStore | null
): void {
  if (process.env.TSRAY_DIFF_PROFILE !== "1") return;
  const baseMetrics = baseSnapshot.projectMetrics;
  const headMetrics = headSnapshot.projectMetrics;
  process.stderr.write(`${JSON.stringify({
    event: "tsray_diff_index",
    seed: Boolean(seed),
    base: baseMetrics,
    head: headMetrics,
    base_projects_total: baseMetrics?.projects_total ?? 0,
    base_projects_cached: baseMetrics?.projects_cached ?? 0,
    base_projects_rebuilt: baseMetrics?.projects_rebuilt ?? 0,
    base_projects_empty: baseMetrics?.projects_empty ?? 0,
    base_workers: baseMetrics?.workers_spawned ?? 0,
    base_files: baseSnapshot.filesCount,
    base_symbols: baseSnapshot.symbols.size,
    base_edges: baseSnapshot.edges.length,
    head_projects_total: headMetrics?.projects_total ?? 0,
    head_projects_cached: headMetrics?.projects_cached ?? 0,
    head_projects_rebuilt: headMetrics?.projects_rebuilt ?? 0,
    head_projects_empty: headMetrics?.projects_empty ?? 0,
    head_workers: headMetrics?.workers_spawned ?? 0,
    head_files: headSnapshot.filesCount,
    head_symbols: headSnapshot.symbols.size,
    head_edges: headSnapshot.edges.length,
  })}\n`);
}

export function cleanupDiffWorktree(
  gitTop: string,
  temporary: string,
  added: boolean
): void {
  if (added) {
    try {
      git(gitTop, ["worktree", "remove", "--force", temporary]);
    } catch {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  } else {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
