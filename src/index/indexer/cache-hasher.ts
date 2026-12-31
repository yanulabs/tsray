import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { sha256, stableStringify } from "../hasher.js";
import { PROJECT_CACHE_VERSION } from "../types.js";
import { toPosix } from "../../util/paths.js";
import type {
  EdgeRecord,
  FileImportEdge,
  FileRecord,
  ProjectCacheEntry,
  ProjectSourceManifest,
  SymbolRecord,
} from "../types.js";
import type {
  IndexAccumulator,
  ParsedProject,
  SerializedProjectIndex,
} from "./types.js";
import type { WorkspaceDependencyIndex } from "../dependencies.js";

type SourceHashCache = Map<
  string,
  { size: number; mtimeMs: number; ctimeMs: number; hash: string }
>;

export interface ProjectHashContext {
  config?: {
    entrypoints?: readonly string[];
    exclude?: readonly string[];
    workspaceScope?: boolean;
  };
  packageEntrypoints?: readonly string[];
}

export interface ResolvedProjectSources {
  sourceHashes: Array<[string, string]>;
  manifest: ProjectSourceManifest;
  manifestMatched: boolean;
}

/**
 * Stat-based fingerprint (size + mtime + ctime) of installed files.
 * Paths under `root` are relativized; outside files contribute only their
 * basename so hashes stay stable across checkout locations.
 */
export function statFingerprint(files: string[], root: string): string[] {
  return files.map((file) => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return `${path.basename(file)}:missing`;
    }
    const relative = path.relative(root, file);
    const key = relative && !relative.startsWith("..") ? toPosix(relative) : path.basename(file);
    return `${key}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  });
}

export class ProjectCacheHasher {
  constructor(
    private readonly root: string,
    private readonly sourceHashCache: SourceHashCache
  ) {}

  private projectStaticPayload(
    project: ParsedProject,
    context: ProjectHashContext
  ): Record<string, unknown> {
    return {
      cacheVersion: PROJECT_CACHE_VERSION,
      projectPath: this.projectCacheKey(project.path),
      compilerOptions: this.normalizeCacheValue(project.options),
      typescriptVersion: ts.version,
      typescriptEnvironment: this.typescriptEnvironment(project.options),
      config: {
        entrypoints: [...(context.config?.entrypoints ?? [])],
        exclude: [...(context.config?.exclude ?? [])],
        workspaceScope: context.config?.workspaceScope !== false,
      },
      packageEntrypoints: [...(context.packageEntrypoints ?? [])].sort(),
    };
  }

  computeProjectStaticFingerprint(
    project: ParsedProject,
    context: ProjectHashContext = {}
  ): string {
    return sha256(stableStringify(this.projectStaticPayload(project, context)));
  }

  computeProjectInputHash(
    project: ParsedProject,
    dependencies: WorkspaceDependencyIndex,
    upstream: string[],
    signatures: Map<string, string>,
    sourceHashes: Map<string, Array<[string, string]>>,
    context: ProjectHashContext = {}
  ): string {
    return sha256(stableStringify({
      ...this.projectStaticPayload(project, context),
      files: sourceHashes.get(project.path) ?? [],
      dependencyFingerprint: dependencies.fingerprint(project.path),
      projectRevision: dependencies.projectRevision(project.path),
      upstream: upstream.map((path) => [
        this.projectCacheKey(path),
        signatures.get(path) ?? "",
        dependencies.projectRevision(path),
      ]),
    }));
  }

  /**
   * Resolves source content hashes for a project. When the stored stat
   * manifest matches the current file list, sizes, and mtimes (plus the
   * TypeScript environment/config fingerprint), the previous content hashes
   * are reused without reading source files. Any mismatch falls back to
   * content hashing so a touched-but-unchanged file still hits the cache.
   */
  resolveProjectSources(
    project: ParsedProject,
    cachedManifest: ProjectSourceManifest | undefined,
    context: ProjectHashContext = {}
  ): ResolvedProjectSources {
    const staticFingerprint = this.computeProjectStaticFingerprint(project, context);
    const files = project.ownedFiles.map((file): [string, number, number] => {
      const key = this.cacheFilePath(file);
      try {
        const stat = fs.statSync(file);
        return [key, stat.size, stat.mtimeMs];
      } catch {
        return [key, -1, -1];
      }
    });
    if (
      cachedManifest &&
      cachedManifest.staticFingerprint === staticFingerprint &&
      cachedManifest.files.length === files.length &&
      cachedManifest.sourceHashes.length === files.length &&
      cachedManifest.files.every((entry, index) => {
        const current = files[index]!;
        return entry[0] === current[0] && entry[1] === current[1] && entry[2] === current[2];
      })
    ) {
      return {
        sourceHashes: cachedManifest.sourceHashes,
        manifest: cachedManifest,
        manifestMatched: true,
      };
    }
    const sourceHashes = project.ownedFiles.map(
      (file): [string, string] => [this.cacheFilePath(file), this.hashSourceFile(file)]
    );
    return {
      sourceHashes,
      manifest: { staticFingerprint, files, sourceHashes },
      manifestMatched: false,
    };
  }

  hashSourceFile(file: string): string {
    try {
      const stat = fs.statSync(file);
      const cached = this.sourceHashCache.get(file);
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs) {
        return cached.hash;
      }
      const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      this.sourceHashCache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, hash });
      return hash;
    } catch {
      return sha256(`missing:${this.cacheFilePath(file)}`);
    }
  }

  cacheFilePath(file: string): string {
    const relative = toPosix(path.relative(this.root, file));
    return relative.startsWith("..") ? file : relative;
  }

  projectCacheKey(projectPath: string): string {
    return this.cacheFilePath(projectPath);
  }

  /**
   * Fingerprint of the installed TypeScript environment the program was
   * built against. Reinstalling dependencies (e.g. switching between npm
   * and pnpm layouts at identical versions) replaces these files; without
   * this, cached diagnostics from a broken install keep being served
   * because sources, options, and resolved versions are unchanged.
   */
  private typescriptEnvironment(options: ts.CompilerOptions): string[] {
    const defaultLib = ts.getDefaultLibFilePath(options);
    const libDir = path.dirname(defaultLib);
    const files = new Set([defaultLib]);
    for (const lib of options.lib ?? []) {
      files.add(path.join(libDir, `lib.${lib.toLowerCase()}.d.ts`));
    }
    files.add(path.join(libDir, "..", "package.json"));
    return statFingerprint([...files], this.root);
  }

  normalizeCacheValue(value: unknown): unknown {
    if (typeof value === "string") {
      return value === this.root || value.startsWith(`${this.root}${path.sep}`)
        ? toPosix(path.relative(this.root, value))
        : value;
    }
    if (Array.isArray(value)) return value.map((item) => this.normalizeCacheValue(item));
    if (value && typeof value === "object") {
      const normalized: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) normalized[key] = this.normalizeCacheValue(item);
      return normalized;
    }
    return value;
  }

  computeProjectSigHash(symbols: Iterable<SymbolRecord>): string {
    const api = [...symbols]
      .filter((symbol) => symbol.exported && !symbol.isTest)
      .map((symbol) => ({
        id: symbol.id,
        kind: symbol.kind,
        sigHash: symbol.sigHash,
        defaultExport: symbol.defaultExport,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    return sha256(stableStringify(api));
  }

  createProjectCacheEntry(
    projectPath: string,
    inputHash: string,
    result: SerializedProjectIndex | IndexAccumulator,
    sourceManifest?: ProjectSourceManifest
  ): ProjectCacheEntry {
    if (result.symbols instanceof Map) {
      const accumulator = result as IndexAccumulator;
      return {
        cacheVersion: PROJECT_CACHE_VERSION,
        projectPath: this.projectCacheKey(projectPath),
        inputHash,
        projectSigHash: this.computeProjectSigHash(accumulator.symbols.values()),
        outputHash: this.computeProjectOutputHash(result),
        symbols: [...accumulator.symbols.values()],
        edges: accumulator.edges,
        fileImports: accumulator.fileImports,
        files: [...accumulator.files.values()],
        warnings: accumulator.warnings,
        prodErrors: accumulator.prodErrors,
        modules: [...accumulator.modules],
        ...(sourceManifest ? { sourceManifest } : {}),
      };
    }
    const serialized = result as SerializedProjectIndex;
    const symbols = new Map(serialized.symbols);
    return {
      cacheVersion: PROJECT_CACHE_VERSION,
      projectPath: this.projectCacheKey(projectPath),
      inputHash,
      projectSigHash: this.computeProjectSigHash(symbols.values()),
      outputHash: this.computeProjectOutputHash(result),
      symbols: [...symbols.values()],
      edges: serialized.edges,
      fileImports: serialized.fileImports,
      files: serialized.files.map(([, file]) => file),
      warnings: serialized.warnings,
      prodErrors: serialized.prodErrors,
      modules: serialized.modules,
      ...(sourceManifest ? { sourceManifest } : {}),
    };
  }


  computeProjectOutputHash(result: SerializedProjectIndex | IndexAccumulator): string {
    const sort = <T>(items: T[], key: (item: T) => string): T[] =>
      items.slice().sort((a, b) => key(a).localeCompare(key(b)));
    if (result.symbols instanceof Map) {
      const accumulator = result as IndexAccumulator;
      return sha256(JSON.stringify({
        symbols: sort([...accumulator.symbols.values()], (symbol) => symbol.id),
        edges: sort(accumulator.edges, (edge) => stableStringify(edge)),
        fileImports: sort(accumulator.fileImports, (edge) => stableStringify(edge)),
        files: sort([...accumulator.files.values()], (file) => file.path),
        modules: sort([...accumulator.modules], (module) => module),
      }));
    }
    const serialized = result as SerializedProjectIndex;
    return sha256(JSON.stringify({
      symbols: sort(serialized.symbols.map(([, symbol]) => symbol), (symbol) => symbol.id),
      edges: sort(serialized.edges, (edge) => stableStringify(edge)),
      fileImports: sort(serialized.fileImports, (edge) => stableStringify(edge)),
      files: sort(serialized.files.map(([, file]) => file), (file) => file.path),
      modules: sort(serialized.modules, (module) => module),
    }));
  }

  computeSnapshotDigest(
    symbols: Map<string, SymbolRecord>,
    edges: EdgeRecord[],
    files: Map<string, FileRecord>,
    fileImports: FileImportEdge[],
    cycles: string[][],
    modules: Set<string>,
    workspaceScope = true
  ): string {
    const hash = createHash("sha256");
    const add = (label: string, value: unknown): void => {
      hash.update(label);
      hash.update("\0");
      hash.update(JSON.stringify(value));
      hash.update("\n");
    };
    const canonical = <T>(items: T[], key: (item: T) => string): T[] =>
      items
        .map((item, index) => ({ item, index, key: key(item) }))
        .sort((a, b) => a.key.localeCompare(b.key) || a.index - b.index)
        .map((entry) => entry.item);
    add("symbols", canonical([...symbols.values()], (symbol) => symbol.id));
    add("edges", canonical(edges, (edge) => stableStringify(edge)));
    add("files", canonical([...files.values()], (file) => file.path));
    add("imports", canonical(fileImports, (edge) => stableStringify(edge)));
    add("cycles", canonical(cycles, (cycle) => stableStringify(cycle)));
    add("modules", [...modules].sort());
    add("workspaceScope", workspaceScope);
    return hash.digest("hex");
  }

}
