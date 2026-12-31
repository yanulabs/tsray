import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { resolveProjectEntries } from "../src/index/indexer/project-resolver.js";
import { createAccumulator, mergeProjectEntry } from "../src/index/indexer/project-accumulator.js";
import { ProjectCacheHasher } from "../src/index/indexer/cache-hasher.js";
import {
  createLanguageService,
  createLanguageServiceDocumentRegistry,
} from "../src/index/indexer/language-service.js";
import { WorkspaceDependencyIndex } from "../src/index/dependencies.js";
import {
  cgroupV2Directories,
  combineAvailableMemory,
  normalizeCgroupV2Path,
  parseCgroupV2AvailableMemory,
} from "../src/util/memory.js";
import { DualCacheStore } from "../src/cache/store.js";
import type {
  IndexSnapshot,
  ProjectCacheEntry,
  ProjectCacheProvider,
} from "../src/index/types.js";
import type {
  ParsedProject,
  SerializedProjectIndex,
} from "../src/index/indexer/types.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const directory of cleanup.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function tempDir(prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(directory);
  return directory;
}

function snapshotPayload(snapshot: IndexSnapshot): string {
  return JSON.stringify({
    symbols: [...snapshot.symbols.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: snapshot.edges.slice().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    files: [...snapshot.files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    fileImports: snapshot.fileImports
      .slice()
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    cycles: snapshot.moduleCycles,
    modules: snapshot.modules,
  });
}

function simpleProject(root: string, relative: string): ParsedProject {
  return {
    path: path.join(root, relative, "tsconfig.json"),
    options: {},
    fileNames: [],
    programFiles: [],
    ownedFiles: [],
    references: [],
  };
}

function emptySerialized(projectPath: string): SerializedProjectIndex {
  return {
    projectPath,
    symbols: [],
    edges: [],
    fileImports: [],
    files: [],
    warnings: [],
    prodErrors: [],
    modules: [],
  };
}

describe("issue #71: cache snapshot and cache-key correctness", () => {
  it("clones merged symbol and edge records instead of mutating cached entries", () => {
    const root = tempDir("tsray-cache-clone-");
    write(root, "package.json", JSON.stringify({ name: "clone-fixture", private: true, workspaces: ["packages/*"] }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({ files: [], references: [{ path: "./packages/app" }, { path: "./packages/ui" }] })
    );
    const compilerOptions = {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
    };
    write(
      root,
      "packages/ui/package.json",
      JSON.stringify({ name: "@clone/ui", version: "1.0.0", main: "./src/index.ts" })
    );
    write(root, "packages/ui/tsconfig.json", JSON.stringify({ compilerOptions, include: ["src"] }));
    write(root, "packages/ui/src/index.ts", "export function useThing(): number {\n  return 1;\n}\n");
    write(
      root,
      "packages/app/package.json",
      JSON.stringify({ name: "@clone/app", version: "1.0.0", dependencies: { "@clone/ui": "workspace:*" } })
    );
    write(
      root,
      "packages/app/tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...compilerOptions, baseUrl: ".", paths: { "@clone/ui": ["../ui/src/index.ts"] } },
        include: ["src"],
        references: [{ path: "../ui" }],
      })
    );
    write(
      root,
      "packages/app/src/index.ts",
      `import { useThing } from "@clone/ui";
export function App(): number {
  return useThing();
}
`
    );

    const indexer = new TsReactIndexer(root, { workspace: true, parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    indexer.setProjectCache(store);
    try {
      const cold = indexer.buildIndex({ fullDiagnostics: true });
      const coldSnapshotJson = JSON.stringify({
        symbols: [...cold.symbols.values()].sort((a, b) => a.id.localeCompare(b.id)),
        edges: cold.edges,
      });
      expect(cold.edges.some((edge) => edge.kind === "uses_hook")).toBe(true);

      const internal = indexer as unknown as {
        projectEntryCache: Map<string, ProjectCacheEntry>;
      };
      const projectKey = path.join(indexer.root, "packages", "app", "tsconfig.json");
      const cachedAfterCold = internal.projectEntryCache.get(projectKey)!;
      const rawHookEdge = cachedAfterCold.edges.find(
        (edge) => edge.toId.includes("useThing") && edge.fromId.includes("App")
      )!;
      expect(rawHookEdge.kind).toBe("calls");
      expect(cachedAfterCold.symbols.every((symbol) => symbol.depHash === "")).toBe(true);

      const warm = indexer.buildIndex({ fullDiagnostics: true });
      expect(warm.edges.some((edge) => edge.kind === "uses_hook")).toBe(true);
      const cachedAfterWarm = internal.projectEntryCache.get(projectKey)!;
      const rawHookEdgeAfterWarm = cachedAfterWarm.edges.find(
        (edge) => edge.toId.includes("useThing") && edge.fromId.includes("App")
      )!;
      expect(rawHookEdgeAfterWarm.kind).toBe("calls");
      expect(cachedAfterWarm.symbols.every((symbol) => symbol.depHash === "")).toBe(true);
      expect(
        JSON.stringify({
          symbols: [...cold.symbols.values()].sort((a, b) => a.id.localeCompare(b.id)),
          edges: cold.edges,
        })
      ).toBe(coldSnapshotJson);
    } finally {
      store.close();
    }
  });

  it("mergeProjectEntry isolates target mutations from source records", () => {
    const source = {
      cacheVersion: 8,
      projectPath: "tsconfig.json",
      inputHash: "x",
      projectSigHash: "y",
      outputHash: "z",
      symbols: [
        {
          id: "sym:src/a.ts#a",
          name: "a",
          kind: "function" as const,
          module: "src",
          file: "src/a.ts",
          line: 1,
          endLine: 1,
          loc: 1,
          members: 0,
          parentId: null,
          exported: true,
          defaultExport: false,
          isTest: false,
          isGenerated: false,
          isEntrypoint: false,
          directive: null,
          complexity: 1,
          propsType: null,
          signature: "() => void",
          doc: "",
          sigHash: "s",
          selfHash: "h",
          depHash: "",
          contentHash: "",
          eligible: true,
          sourcePreview: "",
        },
      ],
      edges: [
        { fromId: "sym:src/a.ts#a", toId: "sym:src/b.ts#b", kind: "calls" as const, file: "src/a.ts", line: 1 },
      ],
      fileImports: [],
      files: [],
      warnings: [],
      prodErrors: [],
      modules: [],
    } satisfies ProjectCacheEntry;
    const target = createAccumulator();
    mergeProjectEntry(target, source);
    const mergedSymbol = target.symbols.get("sym:src/a.ts#a")!;
    mergedSymbol.depHash = "mutated";
    target.edges[0]!.kind = "uses_hook";
    expect(source.symbols[0]!.depHash).toBe("");
    expect(source.edges[0]!.kind).toBe("calls");
  });

  it("invalidates an overlapping test tsconfig when an owned source API changes", () => {
    const root = tempDir("tsray-overlap-");
    write(root, "package.json", JSON.stringify({ name: "overlap-fixture", private: true }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src"],
      })
    );
    write(
      root,
      "tsconfig.test.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src", "test"],
      })
    );
    write(root, "src/foo.ts", "export function foo(): number { return 1; }\n");
    write(root, "test/foo.test.ts", 'import { foo } from "../src/foo";\nexport const value = foo();\n');
    const database = path.join(root, "cache.db");
    const run = () => {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: database });
      indexer.setProjectCache(store);
      try {
        return indexer.buildIndex({ fullDiagnostics: true });
      } finally {
        store.close();
      }
    };

    const cold = run();
    expect(cold.prodErrors).toEqual([]);
    expect(cold.warnings).toEqual([]);
    write(root, "src/foo.ts", "export function foo(value: string): number { return value.length; }\n");
    const warm = run();
    expect(warm.warnings.some((warning) => warning.file === "test/foo.test.ts" && warning.code === 2554)).toBe(true);
    expect(warm.projectMetrics).toMatchObject({ projects_cached: 0, projects_rebuilt: 2 });
  });

  it("recognizes npm/Yarn workspace and file: local dependencies and fingerprints entrypoint fields", () => {
    const root = tempDir("tsray-local-deps-");
    write(root, "package.json", JSON.stringify({ name: "ws-root", private: true, workspaces: ["packages/*"] }));
    write(
      root,
      "packages/core/package.json",
      JSON.stringify({ name: "@ws/core", version: "1.2.0", main: "./src/index.ts" })
    );
    write(root, "packages/core/src/index.ts", "export function core(): number { return 1; }\n");
    write(
      root,
      "packages/app/package.json",
      JSON.stringify({ name: "@ws/app", version: "1.0.0", dependencies: { "@ws/core": "^1.0.0" } })
    );
    write(root, "packages/app/src/index.ts", "export const app = 1;\n");
    write(
      root,
      "packages/app/tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );
    const appTsconfig = path.join(root, "packages/app/tsconfig.json");
    const index = new WorkspaceDependencyIndex(root, [appTsconfig]);
    expect(index.localDependencies(appTsconfig).map((entry) => entry.name)).toContain("@ws/core");
    const before = index.fingerprint(appTsconfig);
    write(
      root,
      "packages/core/package.json",
      JSON.stringify({ name: "@ws/core", version: "1.2.0", main: "./src/other.ts", module: "./src/index.ts" })
    );
    const after = new WorkspaceDependencyIndex(root, [appTsconfig]).fingerprint(appTsconfig);
    expect(after).not.toBe(before);

    const yarnRoot = tempDir("tsray-yarn-workspace-");
    write(yarnRoot, "package.json", JSON.stringify({ name: "yarn-root", private: true, workspaces: ["packages/*"] }));
    write(yarnRoot, "yarn.lock", "# yarn lockfile v1\n\n");
    write(yarnRoot, "packages/core/package.json", JSON.stringify({ name: "@y/core", version: "1.0.0", bin: { y: "./cli.js" } }));
    write(yarnRoot, "packages/app/package.json", JSON.stringify({ name: "@y/app", version: "1.0.0", dependencies: { "@y/core": "*" } }));
    write(yarnRoot, "packages/app/tsconfig.json", JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }));
    const yTsconfig = path.join(yarnRoot, "packages/app/tsconfig.json");
    const yIndex = new WorkspaceDependencyIndex(yarnRoot, [yTsconfig]);
    expect(yIndex.localDependencies(yTsconfig).map((entry) => entry.name)).toContain("@y/core");
    const yBefore = yIndex.fingerprint(yTsconfig);
    write(yarnRoot, "packages/core/package.json", JSON.stringify({ name: "@y/core", version: "1.0.0", bin: { y: "./other.js" } }));
    expect(new WorkspaceDependencyIndex(yarnRoot, [yTsconfig]).fingerprint(yTsconfig)).not.toBe(yBefore);

    const fileRoot = tempDir("tsray-file-deps-");
    write(
      fileRoot,
      "package.json",
      JSON.stringify({ name: "file-root", dependencies: { "local-lib": "file:./packages/local" } })
    );
    write(fileRoot, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }));
    write(fileRoot, "packages/local/package.json", JSON.stringify({ name: "local-lib", version: "1.0.0", types: "./index.d.ts" }));
    const fTsconfig = path.join(fileRoot, "tsconfig.json");
    const fIndex = new WorkspaceDependencyIndex(fileRoot, [fTsconfig]);
    expect(fIndex.localDependencies(fTsconfig).map((entry) => entry.name)).toContain("local-lib");
    const fBefore = fIndex.fingerprint(fTsconfig);
    write(fileRoot, "packages/local/package.json", JSON.stringify({ name: "local-lib", version: "1.0.0", types: "./other.d.ts" }));
    expect(new WorkspaceDependencyIndex(fileRoot, [fTsconfig]).fingerprint(fTsconfig)).not.toBe(fBefore);
  });

  it("includes config, package entrypoints, and package entrypoint fields in input keys", () => {
    const root = tempDir("tsray-input-hash-");
    write(root, "package.json", JSON.stringify({ name: "hash-fixture" }));
    write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }));
    const tsconfig = path.join(root, "tsconfig.json");
    const project: ParsedProject = {
      path: tsconfig,
      options: {},
      fileNames: [],
      programFiles: [],
      ownedFiles: [],
      references: [],
    };
    const hasher = new ProjectCacheHasher(root, new Map());
    const dependencies = new WorkspaceDependencyIndex(root, [tsconfig]);
    const signatures = new Map<string, string>();
    const sources = new Map([[tsconfig, [["src/index.ts", "hash"]] as Array<[string, string]>]]);
    const baseline = hasher.computeProjectInputHash(project, dependencies, [], signatures, sources, {
      config: { entrypoints: [], exclude: [] },
      packageEntrypoints: [],
    });
    expect(
      hasher.computeProjectInputHash(project, dependencies, [], signatures, sources, {
        config: { entrypoints: ["src/cli.ts"], exclude: [] },
        packageEntrypoints: [],
      })
    ).not.toBe(baseline);
    expect(
      hasher.computeProjectInputHash(project, dependencies, [], signatures, sources, {
        config: { entrypoints: [], exclude: ["src/ignored.ts"] },
        packageEntrypoints: [],
      })
    ).not.toBe(baseline);
    expect(
      hasher.computeProjectInputHash(project, dependencies, [], signatures, sources, {
        config: { entrypoints: [], exclude: [] },
        packageEntrypoints: ["src/a.ts"],
      })
    ).not.toBe(baseline);

    const manifestRoot = tempDir("tsray-manifest-main-");
    write(manifestRoot, "package.json", JSON.stringify({ name: "main-fixture", main: "./a.ts" }));
    write(manifestRoot, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }));
    const manifestTsconfig = path.join(manifestRoot, "tsconfig.json");
    const first = new WorkspaceDependencyIndex(manifestRoot, [manifestTsconfig]).fingerprint(manifestTsconfig);
    write(manifestRoot, "package.json", JSON.stringify({ name: "main-fixture", main: "./b.ts" }));
    const second = new WorkspaceDependencyIndex(manifestRoot, [manifestTsconfig]).fingerprint(manifestTsconfig);
    expect(second).not.toBe(first);
  });

  it("invalidates entrypoints from tsray.json and package.json main through the indexer", () => {
    const root = tempDir("tsray-entrypoints-");
    write(root, "package.json", JSON.stringify({ name: "entry-fixture", private: true }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src"],
      })
    );
    write(root, "src/cli.ts", "export function cli(): number { return 1; }\n");
    write(root, "src/lib.ts", "export function lib(): number { return 2; }\n");
    const database = path.join(root, "cache.db");
    const run = () => {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: database });
      indexer.setProjectCache(store);
      try {
        return indexer.buildIndex({ fullDiagnostics: true });
      } finally {
        store.close();
      }
    };

    const cold = run();
    expect([...cold.symbols.values()].find((symbol) => symbol.name === "cli")?.isEntrypoint).toBe(false);
    write(root, "tsray.json", JSON.stringify({ entrypoints: ["src/cli.ts"] }));
    const configChanged = run();
    expect([...configChanged.symbols.values()].find((symbol) => symbol.name === "cli")?.isEntrypoint).toBe(true);
    expect(configChanged.projectMetrics).toMatchObject({ projects_rebuilt: 1 });

    write(root, "package.json", JSON.stringify({ name: "entry-fixture", private: true, main: "./src/lib.ts" }));
    const packageChanged = run();
    expect([...packageChanged.symbols.values()].find((symbol) => symbol.name === "lib")?.isEntrypoint).toBe(true);
    expect(packageChanged.projectMetrics).toMatchObject({ projects_rebuilt: 1 });
  });

  it("reuses cached or prefetched projects when breaking cyclic dependencies", () => {
    const root = tempDir("tsray-cycle-");
    write(root, "package.json", JSON.stringify({ name: "cycle-fixture" }));
    const first = simpleProject(root, "packages/first");
    const second = simpleProject(root, "packages/second");
    first.ownedFiles = [path.join(root, "packages/first/src/index.ts")];
    second.ownedFiles = [path.join(root, "packages/second/src/index.ts")];
    write(root, "packages/first/src/index.ts", "export const first = 1;\n");
    write(root, "packages/second/src/index.ts", "export const second = 2;\n");
    first.references = [second.path];
    second.references = [first.path];
    const parsedProjects = [first, second];
    const activeProjects = [first, second];
    const saved = new Map<string, ProjectCacheEntry>();
    const projectCache: ProjectCacheProvider = {
      readProjects: (projectPaths) =>
        new Map(
          projectPaths.flatMap((projectPath) => {
            const entry = saved.get(projectPath);
            return entry ? [[projectPath, entry] as const] : [];
          })
        ),
      writeProjects: (entries) => {
        for (const entry of entries) saved.set(entry.projectPath, entry);
      },
    };
    const batches: string[][] = [];
    const resolver = (entryCache = new Map<string, ProjectCacheEntry>()) =>
      resolveProjectEntries(
        {
          root,
          parsedProjects,
          activeProjects,
          projectCache,
          projectEntryCache: entryCache,
          dependencyIndex: new WorkspaceDependencyIndex(root, parsedProjects.map((item) => item.path)),
          cacheHasher: new ProjectCacheHasher(root, new Map()),
          runProjects: (projects) => {
            batches.push(projects.map((project) => project.path));
            const results = new Map<string, SerializedProjectIndex>();
            for (const project of projects) results.set(project.path, emptySerialized(project.path));
            return { results, workersSpawned: 0 };
          },
          indexProjectLocal: () => {
            throw new Error("unexpected local fallback");
          },
        },
        true
      );

    const cold = resolver();
    expect(cold.metrics).toMatchObject({ projects_cached: 0, projects_rebuilt: 2 });
    expect(batches.flat().sort()).toEqual([first.path, second.path].sort());
    expect(batches).toHaveLength(1);
    expect(saved.size).toBe(2);

    batches.length = 0;
    const warm = resolver();
    expect(warm.metrics).toMatchObject({ projects_cached: 2, projects_rebuilt: 0 });
    expect(batches).toEqual([]);
  });
});

describe("issue #66: warm manifest fast path", () => {
  it("does not rebuild or construct a language service for touched-but-unchanged files", () => {
    const root = tempDir("tsray-manifest-warm-");
    write(root, "package.json", JSON.stringify({ name: "manifest-fixture" }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src"],
      })
    );
    write(root, "src/index.ts", "export function value(): number { return 1; }\n");
    const database = path.join(root, "cache.db");

    const run = (): { snapshot: IndexSnapshot; hashCalls: number; languageServiceCalls: number } => {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: database });
      indexer.setProjectCache(store);
      const internals = indexer as unknown as {
        createLanguageService(project: ParsedProject): unknown;
        cacheHasher: ProjectCacheHasher;
      };
      let languageServiceCalls = 0;
      const originalCreate = internals.createLanguageService.bind(indexer);
      internals.createLanguageService = (project) => {
        languageServiceCalls++;
        return originalCreate(project);
      };
      let hashCalls = 0;
      const hasher = internals.cacheHasher;
      const originalHash = hasher.hashSourceFile.bind(hasher);
      hasher.hashSourceFile = (file) => {
        hashCalls++;
        return originalHash(file);
      };
      try {
        const snapshot = indexer.buildIndex({ fullDiagnostics: true });
        return { snapshot, hashCalls, languageServiceCalls };
      } finally {
        store.close();
      }
    };

    const cold = run();
    expect(cold.languageServiceCalls).toBe(1);
    const baseline = snapshotPayload(cold.snapshot);

    const file = path.join(root, "src/index.ts");
    const stat = fs.statSync(file);
    const future = new Date(stat.mtimeMs + 10_000);
    fs.utimesSync(file, future, future);

    const touched = run();
    expect(touched.snapshot.projectMetrics).toMatchObject({ projects_cached: 1, projects_rebuilt: 0 });
    expect(touched.languageServiceCalls).toBe(0);
    expect(touched.hashCalls).toBeGreaterThan(0);
    expect(snapshotPayload(touched.snapshot)).toBe(baseline);

    const warm = run();
    expect(warm.snapshot.projectMetrics).toMatchObject({ projects_cached: 1, projects_rebuilt: 0 });
    expect(warm.languageServiceCalls).toBe(0);
    expect(warm.hashCalls).toBe(0);
    expect(snapshotPayload(warm.snapshot)).toBe(baseline);
  }, 60_000);

  it("rehashes same-size rewritten files even when the mtime is restored", () => {
    const root = tempDir("tsray-manifest-rewrite-");
    write(root, "package.json", JSON.stringify({ name: "manifest-rewrite-fixture" }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src"],
      })
    );
    const file = path.join(root, "src/index.ts");
    const original = "export function value(): number { return 1; }\n";
    const replacement = "export function value(): number { return 2; }\n";
    expect(replacement.length).toBe(original.length);
    write(root, "src/index.ts", original);

    const indexer = new TsReactIndexer(root, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    indexer.setProjectCache(store);
    try {
      const internals = indexer as unknown as {
        cacheHasher: ProjectCacheHasher;
      };
      const hasher = internals.cacheHasher;
      let hashCalls = 0;
      const originalHash = hasher.hashSourceFile.bind(hasher);
      hasher.hashSourceFile = (sourceFile) => {
        hashCalls++;
        return originalHash(sourceFile);
      };

      const cold = indexer.buildIndex({ fullDiagnostics: true });
      const coldSymbol = [...cold.symbols.values()].find((symbol) => symbol.name === "value")!;
      hashCalls = 0;

      const stat = fs.statSync(file);
      fs.writeFileSync(file, replacement);
      fs.utimesSync(file, stat.atime, stat.mtime);
      indexer.notifyFilesChanged([file]);
      const warm = indexer.buildIndex({ fullDiagnostics: false });
      const warmSymbol = [...warm.symbols.values()].find((symbol) => symbol.name === "value")!;

      expect(hashCalls).toBeGreaterThan(0);
      expect(warmSymbol.contentHash).not.toBe(coldSymbol.contentHash);
      expect(warm.projectMetrics).toMatchObject({ projects_cached: 0, projects_rebuilt: 1 });
    } finally {
      store.close();
    }
  }, 60_000);
});

describe("issue #65: worker memory reductions", () => {
  it("reuses parsed default lib source files across project language services", () => {
    const root = tempDir("tsray-lib-reuse-");
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "src/b.ts", "export const b = 2;\n");
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };
    const registry = createLanguageServiceDocumentRegistry();
    const sourceFileFor = (relative: string): ts.SourceFile | undefined => {
      const file = path.join(root, relative);
      const languageService = createLanguageService(
        {
          path: path.join(root, "tsconfig.json"),
          options,
          fileNames: [file],
          programFiles: [file],
          ownedFiles: [file],
          references: [],
        },
        {
          root,
          fileVersions: new Map([[file, 1]]),
          scriptSnapshots: new Map(),
          documentRegistry: registry,
        }
      );
      try {
        return languageService.getProgram()?.getSourceFile(ts.getDefaultLibFilePath(options));
      } finally {
        languageService.dispose();
      }
    };
    const first = sourceFileFor("src/a.ts");
    const second = sourceFileFor("src/b.ts");
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  it("produces the same graph digest with parallel and sequential indexing", () => {
    const workspace = fileURLToPath(new URL("./fixtures/workspace", import.meta.url));
    const sequential = new TsReactIndexer(workspace, { workspace: true, parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const parallel = new TsReactIndexer(workspace, { workspace: true }).buildIndex({
      fullDiagnostics: true,
    });
    expect(parallel.symbols.size).toBe(sequential.symbols.size);
    expect(parallel.files.size).toBe(sequential.files.size);
    expect(parallel.edges.length).toBe(sequential.edges.length);
    expect(parallel.graphDigest).toBe(sequential.graphDigest);
  }, 60_000);
});

describe("issue #79: Linux cgroup v2 memory detection", () => {
  it("trims cgroup paths, detects parent slices, and applies clamping and headroom", () => {
    expect(normalizeCgroupV2Path(" /kubepods.slice/pod.slice/container.scope\n")).toBe(
      "/kubepods.slice/pod.slice/container.scope"
    );
    expect(normalizeCgroupV2Path("/")).toBeNull();

    const root = tempDir("tsray-cgroup-");
    write(root, "memory.max", "max\n");
    write(root, "memory.current", "0\n");
    write(root, "kubepods.slice/memory.max", "max\n");
    write(root, "kubepods.slice/memory.current", "0\n");
    write(root, "kubepods.slice/pod.slice/memory.max", "1000\n");
    write(root, "kubepods.slice/pod.slice/memory.current", "200\n");
    write(root, "kubepods.slice/pod.slice/container.scope/memory.max", "max\n");
    write(root, "kubepods.slice/pod.slice/container.scope/memory.current", "50\n");

    const subgroup = " /kubepods.slice/pod.slice/container.scope\n";
    const directories = cgroupV2Directories(subgroup, root);
    expect(directories[0]).toBe(path.join(root, "kubepods.slice/pod.slice/container.scope"));
    expect(directories).toContain(path.join(root, "kubepods.slice"));
    expect(directories[directories.length - 1]).toBe(path.resolve(root));
    expect(parseCgroupV2AvailableMemory(subgroup, root)).toBe(800);

    const GB = 1024 ** 3;
    expect(combineAvailableMemory(8 * GB, { platform: "linux", containerBytes: 16 * GB })).toBe(
      8 * GB - 8 * GB * 0.05
    );
    expect(combineAvailableMemory(8 * GB, { platform: "linux", containerBytes: 1 * GB })).toBe(
      1 * GB - 1 * GB * 0.05
    );
    expect(
      combineAvailableMemory(8 * GB, { platform: "linux", freeBytes: 4 * GB, reclaimableBytes: null })
    ).toBe(4 * GB - 8 * GB * 0.05);
  });
});

describe("local workspace dependency range matching", () => {
  const cases: Array<{ version: string; range: string; matched: boolean }> = [
    { version: "1.0.0", range: "^1.5.0", matched: false },
    { version: "1.5.0", range: "^1.5.0", matched: true },
    { version: "2.3.0", range: "^1.0.0 || ^2.0.0", matched: true },
    { version: "2.3.0-beta.2", range: ">=2.3.0-beta.1 <3.0.0", matched: true },
    { version: "1.2.3", range: "~1.2.0", matched: true },
    { version: "1.2.3", range: "1.2.x", matched: true },
    { version: "1.2.3", range: "<1.2.0", matched: false },
  ];

  for (const { version, range, matched } of cases) {
    it(`matches ${version} against ${range}: ${matched}`, () => {
      const root = tempDir("tsray-local-range-");
      write(
        root,
        "package.json",
        JSON.stringify({ name: "range-root", private: true, workspaces: ["packages/*"] })
      );
      write(
        root,
        "packages/local/package.json",
        JSON.stringify({
          name: "@test/local",
          version,
          main: "./a.ts",
        })
      );
      write(
        root,
        "apps/app/package.json",
        JSON.stringify({
          name: "@test/app",
          version: "1.0.0",
          dependencies: { "@test/local": range },
        })
      );
      write(root, "apps/app/tsconfig.json", "{}");
      const projectPath = path.join(root, "apps/app/tsconfig.json");
      const before = new WorkspaceDependencyIndex(root, [projectPath]).fingerprint(projectPath);
      write(
        root,
        "packages/local/package.json",
        JSON.stringify({
          name: "@test/local",
          version,
          main: "./b.ts",
        })
      );
      const after = new WorkspaceDependencyIndex(root, [projectPath]).fingerprint(projectPath);
      expect(after !== before).toBe(matched);
    });
  }
});
