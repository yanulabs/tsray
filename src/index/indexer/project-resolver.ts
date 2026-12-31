import { sha256 } from "../hasher.js";
import { WorkspaceDependencyIndex } from "../dependencies.js";
import type {
  ProjectCacheEntry,
  ProjectCacheProvider,
  ProjectIndexDetail,
  ProjectIndexMetrics,
  ProjectSourceManifest,
  TsrayConfig,
} from "../types.js";
import type { ProjectCacheHasher, ProjectHashContext } from "./cache-hasher.js";
import type {
  IndexAccumulator,
  ParsedProject,
  SerializedProjectIndex,
} from "./types.js";
import {
  buildProjectDependencies,
  topologicalProjectOrder,
} from "./project-graph.js";
import { isIndexAccumulator } from "./serialize.js";

export interface ProjectEntryResolverDeps {
  root: string;
  parsedProjects: ParsedProject[];
  activeProjects: ParsedProject[];
  projectCache: ProjectCacheProvider | null;
  projectEntryCache: Map<string, ProjectCacheEntry>;
  dependencyIndex: WorkspaceDependencyIndex | null;
  cacheHasher: ProjectCacheHasher;
  config?: Pick<TsrayConfig, "entrypoints" | "exclude" | "workspaceScope">;
  packageEntrypoints?: string[];
  dirtyFiles?: ReadonlySet<string>;
  runProjects(
    projects: ParsedProject[],
    fullDiagnostics: boolean
  ): { results: Map<string, SerializedProjectIndex>; workersSpawned: number };
  indexProjectLocal(
    project: ParsedProject,
    fullDiagnostics: boolean
  ): IndexAccumulator;
}

export function resolveProjectEntries(
  deps: ProjectEntryResolverDeps,
  fullDiagnostics: boolean
): {
  entries: Map<string, ProjectCacheEntry>;
  metrics: ProjectIndexMetrics;
  details: ProjectIndexDetail[];
  projectEntryCache: Map<string, ProjectCacheEntry>;
  dependencyIndex: WorkspaceDependencyIndex;
} {
    const metrics: ProjectIndexMetrics = {
      projects_total: deps.activeProjects.length,
      projects_cached: 0,
      projects_rebuilt: 0,
      projects_empty: deps.parsedProjects.length - deps.activeProjects.length,
      workers_spawned: 0,
      diagnostics_cached: 0,
    };
    const entries = new Map<string, ProjectCacheEntry>();
    const details: ProjectIndexDetail[] = deps.parsedProjects
      .filter((project) => project.ownedFiles.length === 0)
      .map((project) => ({
        project: deps.cacheHasher.projectCacheKey(project.path),
        status: "empty",
        files: 0,
        diagnostics_cached: 0,
        project_sig_hash: null,
      }));
    const dependencies =
      deps.dependencyIndex ??
      new WorkspaceDependencyIndex(
        deps.root,
        deps.parsedProjects.map((project) => project.path)
      );
    const projectCache = deps.projectCache;
    const hashContext: ProjectHashContext = {
      config: deps.config,
      packageEntrypoints: deps.packageEntrypoints,
    };

    if (!projectCache) {
      const results = deps.runProjects(deps.activeProjects, fullDiagnostics);
      metrics.workers_spawned = results.workersSpawned;
      metrics.projects_rebuilt = deps.activeProjects.length;
      for (const project of deps.activeProjects) {
        const result = results.results.get(project.path) ?? deps.indexProjectLocal(project, fullDiagnostics);
        const entry = deps.cacheHasher.createProjectCacheEntry(project.path, "", result);
        entries.set(project.path, entry);
        details.push({
          project: deps.cacheHasher.projectCacheKey(project.path),
          status: "rebuilt",
          files: isIndexAccumulator(result)
            ? result.files.size
            : result.files.length,
          diagnostics_cached: 0,
          project_sig_hash: entry.projectSigHash,
        });
      }
      return { entries, metrics, details, projectEntryCache: deps.projectEntryCache, dependencyIndex: dependencies };
    }

    const projectDependencies = buildProjectDependencies(deps.activeProjects, dependencies);
    const order = topologicalProjectOrder(deps.activeProjects, projectDependencies);

    const cacheKeys = new Map<string, string>();
    const lookupKeys: string[] = [];
    for (const project of deps.activeProjects) {
      const key = deps.cacheHasher.projectCacheKey(project.path);
      cacheKeys.set(project.path, key);
      if (!deps.projectEntryCache.has(project.path)) lookupKeys.push(key);
    }
    const lookupKeySet = new Set(lookupKeys);
    const persisted =
      lookupKeys.length > 0
        ? projectCache.readProjects(lookupKeys)
        : new Map<string, ProjectCacheEntry>();

    const sourceHashes = new Map<string, Array<[string, string]>>();
    const sourceManifests = new Map<string, ProjectSourceManifest>();
    const manifestMatched = new Map<string, boolean>();
    for (const project of deps.activeProjects) {
      const key = cacheKeys.get(project.path)!;
      const cachedEntry =
        deps.projectEntryCache.get(project.path) ?? persisted.get(key);
      const resolvedSources = deps.cacheHasher.resolveProjectSources(
        project,
        cachedEntry?.sourceManifest,
        hashContext,
        { dirtyFiles: deps.dirtyFiles }
      );
      sourceHashes.set(project.path, resolvedSources.sourceHashes);
      sourceManifests.set(project.path, resolvedSources.manifest);
      manifestMatched.set(project.path, resolvedSources.manifestMatched);
    }

    const emptySigHash = sha256("tsray-empty-project:v1");
    const signatures = new Map<string, string>();
    for (const project of deps.parsedProjects) {
      if (project.ownedFiles.length === 0) signatures.set(project.path, emptySigHash);
    }
    const pending = new Set(deps.activeProjects.map((project) => project.path));
    const writes: ProjectCacheEntry[] = [];
    const prefetched = new Map<string, SerializedProjectIndex | IndexAccumulator>();
    const initialMisses = deps.activeProjects.filter((project) => {
      if (deps.projectEntryCache.has(project.path)) return false;
      return !persisted.has(cacheKeys.get(project.path)!);
    });
    if (initialMisses.length > 0) {
      const results = deps.runProjects(initialMisses, fullDiagnostics);
      metrics.workers_spawned += results.workersSpawned;
      for (const project of initialMisses) {
        prefetched.set(
          project.path,
          results.results.get(project.path) ?? deps.indexProjectLocal(project, fullDiagnostics)
        );
      }
    }

    const resolveWithoutBuild = (
      project: ParsedProject,
      inputHash: string
    ): "rebuilt" | "cached" | null => {
      const manifest = sourceManifests.get(project.path);
      const prefetchedResult = prefetched.get(project.path);
      if (prefetchedResult) {
        const entry = deps.cacheHasher.createProjectCacheEntry(
          project.path,
          inputHash,
          prefetchedResult,
          manifest
        );
        entries.set(project.path, entry);
        signatures.set(project.path, entry.projectSigHash);
        pending.delete(project.path);
        metrics.projects_rebuilt++;
        writes.push(entry);
        details.push({
          project: deps.cacheHasher.projectCacheKey(project.path),
          status: "rebuilt",
          files: entry.files.length,
          diagnostics_cached: 0,
          project_sig_hash: entry.projectSigHash,
        });
        return "rebuilt";
      }
      const key = cacheKeys.get(project.path)!;
      let hit = deps.projectEntryCache.get(project.path);
      if (!hit || hit.inputHash !== inputHash) {
        hit = lookupKeySet.has(key)
          ? persisted.get(key)
          : projectCache.readProjects([key]).get(key);
      }
      if (!hit || hit.inputHash !== inputHash) return null;
      let resolvedHit = hit;
      if (manifest && manifestMatched.get(project.path) === false) {
        resolvedHit = { ...hit, sourceManifest: manifest };
        writes.push(resolvedHit);
      }
      entries.set(project.path, resolvedHit);
      signatures.set(project.path, resolvedHit.projectSigHash);
      pending.delete(project.path);
      metrics.projects_cached++;
      metrics.diagnostics_cached += resolvedHit.files.length;
      details.push({
        project: deps.cacheHasher.projectCacheKey(project.path),
        status: "cached",
        files: resolvedHit.files.length,
        diagnostics_cached: resolvedHit.files.length,
        project_sig_hash: resolvedHit.projectSigHash,
      });
      return "cached";
    };

    while (pending.size > 0) {
      const ready: Array<{ project: ParsedProject; inputHash: string }> = [];
      let resolvedThisPass = false;
      for (const project of order) {
        if (!pending.has(project.path)) continue;
        const upstream = [...(projectDependencies.get(project.path) ?? [])].sort();
        if (!upstream.every((dependency) => signatures.has(dependency))) continue;
        const inputHash = deps.cacheHasher.computeProjectInputHash(
          project,
          dependencies,
          upstream,
          signatures,
          sourceHashes,
          hashContext
        );
        if (resolveWithoutBuild(project, inputHash)) {
          resolvedThisPass = true;
          continue;
        }
        ready.push({ project, inputHash });
      }

      if (ready.length === 0) {
        if (resolvedThisPass) continue;
        const project = order.find((candidate) => pending.has(candidate.path));
        if (!project) break;
        const upstream = [...(projectDependencies.get(project.path) ?? [])].sort();
        const inputHash = deps.cacheHasher.computeProjectInputHash(
          project,
          dependencies,
          upstream,
          signatures,
          sourceHashes,
          hashContext
        );
        if (resolveWithoutBuild(project, inputHash)) {
          continue;
        }
        ready.push({ project, inputHash });
      }

      metrics.projects_rebuilt += ready.length;
      const results = deps.runProjects(ready.map((item) => item.project), fullDiagnostics);
      metrics.workers_spawned += results.workersSpawned;
      for (const item of ready) {
        const result = results.results.get(item.project.path) ?? deps.indexProjectLocal(item.project, fullDiagnostics);
        const entry = deps.cacheHasher.createProjectCacheEntry(
          item.project.path,
          item.inputHash,
          result,
          sourceManifests.get(item.project.path)
        );
        entries.set(item.project.path, entry);
        signatures.set(item.project.path, entry.projectSigHash);
        pending.delete(item.project.path);
        writes.push(entry);
        details.push({
          project: deps.cacheHasher.projectCacheKey(item.project.path),
          status: "rebuilt",
          files: entry.files.length,
          diagnostics_cached: 0,
          project_sig_hash: entry.projectSigHash,
        });
      }
    }

    projectCache.writeProjects(writes);
    deps.projectEntryCache = new Map(entries);
    details.sort((a, b) => a.project.localeCompare(b.project));
    return { entries, metrics, details, projectEntryCache: deps.projectEntryCache, dependencyIndex: dependencies };
  }
