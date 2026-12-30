import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { resolveProjectEntries } from "../src/index/indexer/project-resolver.js";
import { ProjectCacheHasher } from "../src/index/indexer/cache-hasher.js";
import { WorkspaceDependencyIndex } from "../src/index/dependencies.js";
import { DualCacheStore, ReadOnlyProjectCacheStore } from "../src/cache/store.js";
import { DatabaseSync } from "../src/cache/store/sqlite.js";
import { WorkingStore } from "../src/cache/store/working-store.js";
import { getDeadCode, getHotspots } from "../src/index/queries.js";
import { stableStringify } from "../src/index/hasher.js";
import { statFingerprint } from "../src/index/indexer/cache-hasher.js";
import { PROJECT_CACHE_VERSION } from "../src/index/types.js";
import type {
  IndexSnapshot,
  ProjectCacheEntry,
  ProjectCacheProvider,
} from "../src/index/types.js";
import type { ParsedProject, SerializedProjectIndex } from "../src/index/indexer/types.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const directory of cleanup.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-project-cache-"));
  cleanup.push(root);
  write(root, "package.json", JSON.stringify({ name: "cache-fixture", private: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - 'packages/*'\n");
  write(root, "tsconfig.json", JSON.stringify({
    files: [],
    references: [
      { path: "./apps/app" },
      { path: "./packages/leaf" },
      { path: "./packages/shared" },
      { path: "./packages/other" },
    ],
  }));
  write(root, "packages/shared/package.json", JSON.stringify({
    name: "@test/shared",
    version: "1.0.0",
    types: "./src/index.ts",
    exports: { ".": "./src/index.ts" },
  }));
  write(root, "packages/shared/tsconfig.json", JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
    include: ["src"],
  }));
  write(root, "packages/shared/src/index.ts", "export interface SharedProps { value: string }\nexport function shared(): number { return 1 }\n");
  write(root, "packages/leaf/package.json", JSON.stringify({
    name: "@test/leaf",
    version: "1.0.0",
    dependencies: { "@test/shared": "workspace:*" },
    types: "./src/index.ts",
  }));
  write(root, "packages/leaf/tsconfig.json", JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
    include: ["src"],
    references: [{ path: "../shared" }],
  }));
  write(root, "packages/leaf/src/index.ts", "import { shared } from '@test/shared';\nexport function leaf(): number { return shared() + 1 }\n");
  write(root, "packages/other/package.json", JSON.stringify({ name: "@test/other", version: "1.0.0" }));
  write(root, "packages/other/tsconfig.json", JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
    include: ["src"],
  }));
  write(root, "packages/other/src/index.ts", "export function other(): number { return 3 }\n");
  write(root, "apps/app/package.json", JSON.stringify({
    name: "@test/app",
    version: "1.0.0",
    dependencies: { "@test/leaf": "workspace:*", "external-lib": "^1.0.0" },
    devDependencies: { typescript: "~5.9.0" },
  }));
  write(root, "apps/app/tsconfig.json", JSON.stringify({
    compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
    include: ["src"],
    references: [{ path: "../../packages/leaf" }],
  }));
  write(root, "apps/app/src/index.ts", "import { leaf } from '@test/leaf';\nexport function app(): number { return leaf() + 1 }\n");
  write(root, "pnpm-lock.yaml", `lockfileVersion: '9.0'
importers:
  .: {}
  apps/app:
    dependencies:
      '@test/leaf':
        specifier: workspace:*
        version: link:../../packages/leaf
      external-lib:
        specifier: ^1.0.0
        version: 1.2.0
    devDependencies:
      typescript:
        specifier: ~5.9.0
        version: 5.9.3
  packages/leaf:
    dependencies:
      '@test/shared':
        specifier: workspace:*
        version: link:../shared
  packages/shared: {}
  packages/other: {}
packages:
  external-lib@1.2.0:
    resolution: { integrity: sha512-external }
  typescript@5.9.3:
    resolution: { integrity: sha512-typescript }
snapshots:
  external-lib@1.2.0:
    dependencies:
      transitive-lib: 2.0.0
  transitive-lib@2.0.0: {}
  typescript@5.9.3: {}
`);
  return root;
}

function run(root: string): IndexSnapshot {
  const indexer = new TsReactIndexer(root, { workspace: true, parallel: false });
  const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: path.join(root, "cache.db") });
  indexer.setProjectCache(store);
  try {
    const snapshot = indexer.buildIndex({ fullDiagnostics: true });
    store.syncWorking(snapshot);
    return snapshot;
  } finally {
    store.close();
  }
}

function digest(snapshot: IndexSnapshot): string {
  const payload = {
    symbols: [...snapshot.symbols.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: snapshot.edges.slice().sort((a, b) => stableStringify(a).localeCompare(stableStringify(b))),
    files: [...snapshot.files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    fileImports: snapshot.fileImports.slice().sort((a, b) => stableStringify(a).localeCompare(stableStringify(b))),
    cycles: snapshot.moduleCycles,
    hotspots: getHotspots(snapshot, 1000),
    deadCode: getDeadCode(snapshot, true),
  };
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

describe("per-project persistent cache", () => {
  it("skips every non-empty project on a full warm run with an identical graph", () => {
    const root = fixture();
    const cold = run(root);
    const warm = run(root);

    expect(cold.projectMetrics).toMatchObject({
      projects_total: 4,
      projects_cached: 0,
      projects_rebuilt: 4,
      projects_empty: 1,
      workers_spawned: 0,
    });
    expect(warm.projectMetrics).toMatchObject({
      projects_total: 4,
      projects_cached: 4,
      projects_rebuilt: 0,
      projects_empty: 1,
      workers_spawned: 0,
      diagnostics_cached: 4,
    });
    expect(digest(warm)).toBe(digest(cold));
  });

  it("keeps cached file stats immutable across same-process rebuilds", () => {
    const root = fixture();
    const indexer = new TsReactIndexer(root, { workspace: true, parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: path.join(root, "cache.db") });
    indexer.setProjectCache(store);
    try {
      const cold = indexer.buildIndex({ fullDiagnostics: true });
      const warm = indexer.buildIndex({ fullDiagnostics: true });
      const repeated = indexer.buildIndex({ fullDiagnostics: true });
      expect(warm.files).toEqual(cold.files);
      expect(repeated.files).toEqual(cold.files);
      expect(repeated.projectMetrics).toMatchObject({ projects_cached: 4, projects_rebuilt: 0 });
    } finally {
      store.close();
    }
  });

  it("does not cascade an implementation-only edit", () => {
    const root = fixture();
    run(root);
    write(root, "packages/shared/src/index.ts", "export interface SharedProps { value: string }\nexport function shared(): number { return 2 }\n");
    const snapshot = run(root);

    expect(snapshot.projectMetrics).toMatchObject({
      projects_total: 4,
      projects_cached: 3,
      projects_rebuilt: 1,
      projects_empty: 1,
      workers_spawned: 0,
    });
  });

  it("cascades an exported signature edit to downstream projects", () => {
    const root = fixture();
    run(root);
    write(root, "packages/shared/src/index.ts", "export interface SharedProps { value: number }\nexport function shared(): number { return 1 }\n");
    const snapshot = run(root);

    expect(snapshot.projectMetrics).toMatchObject({
      projects_total: 4,
      projects_cached: 2,
      projects_rebuilt: 2,
      projects_empty: 1,
      workers_spawned: 0,
    });
  });

  it("does not propagate a local package devDependency to consumers", () => {
    const root = fixture();
    run(root);
    const manifestPath = path.join(root, "packages/leaf/package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.devDependencies = { ...manifest.devDependencies, vitest: "^3.0.0" };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const snapshot = run(root);
    expect(snapshot.projectMetrics).toMatchObject({ projects_cached: 3, projects_rebuilt: 1 });
  });

  it("uses canonical project keys for symlinked tsconfigs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-project-symlink-"));
    cleanup.push(root);
    write(root, "package.json", JSON.stringify({ name: "symlink-fixture" }));
    write(root, "tsconfig.json", JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
      include: ["src"],
    }));
    write(root, "src/index.ts", "export const value = 1;\n");
    fs.symlinkSync("tsconfig.json", path.join(root, "alias.json"));

    const runLinked = () => {
      const indexer = new TsReactIndexer(root, { tsconfig: "alias.json", parallel: false });
      const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: path.join(root, "cache.db") });
      indexer.setProjectCache(store);
      try {
        expect(indexer.getProjectConfigs()[0]?.path).toBe("tsconfig.json");
        return indexer.buildIndex({ fullDiagnostics: true });
      } finally {
        store.close();
      }
    };
    runLinked();
    expect(runLinked().projectMetrics).toMatchObject({ projects_total: 1, projects_cached: 1, projects_rebuilt: 0 });
  });

  it("scopes devDependency and unrelated lockfile edits to the owning project", () => {
    const root = fixture();
    run(root);
    const manifestPath = path.join(root, "apps/app/package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.devDependencies["new-dev-tool"] = "^1.0.0";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const dependencyEdit = run(root);
    expect(dependencyEdit.projectMetrics).toMatchObject({ projects_cached: 3, projects_rebuilt: 1 });

    const lockPath = path.join(root, "pnpm-lock.yaml");
    fs.appendFileSync(lockPath, "\n  unrelated-package@9.0.0:\n    resolution: { integrity: sha512-unrelated }\n");
    const unrelatedEdit = run(root);
    expect(unrelatedEdit.projectMetrics).toMatchObject({ projects_cached: 4, projects_rebuilt: 0 });
  });

  it("batches cold rebuilds across dependent projects into one worker pass", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-cold-batch-"));
    cleanup.push(root);
    const project = (relative: string, references: string[] = []): ParsedProject => {
      const directory = path.join(root, relative);
      fs.mkdirSync(directory, { recursive: true });
      return {
        path: path.join(directory, "tsconfig.json"),
        options: {},
        fileNames: [],
        programFiles: [],
        ownedFiles: [],
        references,
      };
    };
    const first = project("packages/first");
    const second = project("packages/second", [first.path]);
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
            batches.push(projects.map((item) => item.path));
            const results = new Map<string, SerializedProjectIndex>();
            for (const item of projects) {
              results.set(item.path, {
                projectPath: item.path,
                symbols: [],
                edges: [],
                fileImports: [],
                files: [],
                warnings: [],
                prodErrors: [],
                modules: [],
              });
            }
            return { results, workersSpawned: 2 };
          },
          indexProjectLocal: () => {
            throw new Error("unexpected local fallback");
          },
        },
        true
      );

    const cold = resolver();
    expect(batches).toEqual([[first.path, second.path]]);
    expect(cold.metrics).toMatchObject({
      projects_total: 2,
      projects_cached: 0,
      projects_rebuilt: 2,
      workers_spawned: 2,
    });
    expect(saved.size).toBe(2);

    batches.length = 0;
    const warm = resolver();
    expect(batches).toEqual([]);
    expect(warm.metrics).toMatchObject({
      projects_total: 2,
      projects_cached: 2,
      projects_rebuilt: 0,
      workers_spawned: 0,
    });
  });

  it("handles unindexed link: dependencies without crashing in fingerprint()", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-dep-link-"));
    cleanup.push(root);
    write(root, "package.json", JSON.stringify({
      name: "link-app",
      dependencies: { "missing-local": "link:../does-not-exist" },
    }));
    write(root, "tsconfig.json", JSON.stringify({ include: ["src"] }));
    write(root, "pnpm-lock.yaml", `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      missing-local:
        specifier: link:../does-not-exist
        version: link:../does-not-exist
`);
    const index = new WorkspaceDependencyIndex(root, [path.join(root, "tsconfig.json")]);
    expect(() => index.fingerprint(path.join(root, "tsconfig.json"))).not.toThrow();
  });

  it("fingerprints Yarn v1 lockfiles and Yarn Berry multi-descriptor entries", () => {
    const yarnV1Root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-yarn-v1-"));
    cleanup.push(yarnV1Root);
    write(yarnV1Root, "package.json", JSON.stringify({
      name: "yarn-v1-app",
      dependencies: { "@scope/pkg": "^1.0.0" },
    }));
    write(yarnV1Root, "tsconfig.json", JSON.stringify({ include: ["src"] }));
    write(yarnV1Root, "yarn.lock", `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.
# yarn lockfile v1

"@scope/pkg@^1.0.0", "@scope/pkg@^1.2.0":
  version "1.2.3"
  resolved "https://registry.yarnpkg.com/@scope/pkg/-/pkg-1.2.3.tgz#abc"
  integrity sha512-v1a
  dependencies:
    helper "^2.0.0"

helper@^2.0.0:
  version "2.0.1"
  resolved "https://registry.yarnpkg.com/helper/-/helper-2.0.1.tgz#def"
  integrity sha512-helper1
`);
    const tsconfigV1 = path.join(yarnV1Root, "tsconfig.json");
    const beforeV1 = new WorkspaceDependencyIndex(yarnV1Root, [tsconfigV1]).fingerprint(tsconfigV1);

    write(yarnV1Root, "yarn.lock", `# yarn lockfile v1

"@scope/pkg@^1.0.0", "@scope/pkg@^1.2.0":
  version "1.2.4"
  resolved "https://registry.yarnpkg.com/@scope/pkg/-/pkg-1.2.4.tgz#ghi"
  integrity sha512-v1b
  dependencies:
    helper "^2.0.0"

helper@^2.0.0:
  version "2.0.1"
  resolved "https://registry.yarnpkg.com/helper/-/helper-2.0.1.tgz#def"
  integrity sha512-helper1
`);
    const afterV1 = new WorkspaceDependencyIndex(yarnV1Root, [tsconfigV1]).fingerprint(tsconfigV1);
    expect(afterV1).not.toBe(beforeV1);

    const berryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-yarn-berry-"));
    cleanup.push(berryRoot);
    write(berryRoot, "package.json", JSON.stringify({
      name: "yarn-berry-app",
      dependencies: { beta: "^2.0.0" },
    }));
    write(berryRoot, "tsconfig.json", JSON.stringify({ include: ["src"] }));
    write(berryRoot, "yarn.lock", `__metadata:
  version: 8

"alpha@npm:^1.0.0, beta@npm:^2.0.0":
  version: 2.1.0
  resolution: "beta@npm:2.1.0"
  checksum: checksum-a
`);
    const tsconfigBerry = path.join(berryRoot, "tsconfig.json");
    const beforeBerry = new WorkspaceDependencyIndex(berryRoot, [tsconfigBerry]).fingerprint(tsconfigBerry);

    write(berryRoot, "yarn.lock", `__metadata:
  version: 8

"alpha@npm:^1.0.0, beta@npm:^2.0.0":
  version: 2.2.0
  resolution: "beta@npm:2.2.0"
  checksum: checksum-b
`);
    const afterBerry = new WorkspaceDependencyIndex(berryRoot, [tsconfigBerry]).fingerprint(tsconfigBerry);
    expect(afterBerry).not.toBe(beforeBerry);
  });
});

describe("project cache row reading", () => {
  function cacheEntry(projectPath: string): ProjectCacheEntry {
    return {
      cacheVersion: PROJECT_CACHE_VERSION,
      projectPath,
      inputHash: `input-${projectPath}`,
      projectSigHash: `sig-${projectPath}`,
      outputHash: `output-${projectPath}`,
      symbols: [],
      edges: [],
      fileImports: [],
      files: [],
      warnings: [],
      prodErrors: [],
      modules: [],
    };
  }

  it("skips malformed rows while preserving valid entries in read-only and working stores", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-project-cache-corrupt-"));
    cleanup.push(root);
    const databasePath = path.join(root, "cache.db");
    const first = cacheEntry("/projects/first/tsconfig.json");
    const second = cacheEntry("/projects/second/tsconfig.json");
    const corruptJsonPath = "/projects/corrupt/tsconfig.json";
    const nullPath = "/projects/null/tsconfig.json";
    const arrayPath = "/projects/array/tsconfig.json";
    const mismatchPath = "/projects/mismatch/tsconfig.json";
    const projectPaths = [
      first.projectPath,
      corruptJsonPath,
      nullPath,
      arrayPath,
      mismatchPath,
      second.projectPath,
    ];

    const db = new DatabaseSync(databasePath);
    const working = new WorkingStore(db);
    try {
      working.writeProjects([first, second]);
      const insert = db.prepare(
        "INSERT OR REPLACE INTO project_cache (project_path, input_hash, project_sig_hash, payload_json) VALUES (?, ?, ?, ?)"
      );
      insert.run(corruptJsonPath, "h", "s", "{not json");
      insert.run(nullPath, "h", "s", "null");
      insert.run(arrayPath, "h", "s", "[]");
      insert.run(
        mismatchPath,
        "h",
        "s",
        JSON.stringify({ ...first, projectPath: "/projects/other/tsconfig.json" })
      );

      const workingResult = working.readProjects(projectPaths);
      expect([...workingResult.keys()]).toEqual([first.projectPath, second.projectPath]);
      expect(workingResult.get(first.projectPath)).toEqual(first);
      expect(workingResult.get(second.projectPath)).toEqual(second);
    } finally {
      working.close();
    }

    const readOnly = new ReadOnlyProjectCacheStore(databasePath);
    try {
      const readOnlyResult = readOnly.readProjects(projectPaths);
      expect([...readOnlyResult.keys()]).toEqual([first.projectPath, second.projectPath]);
      expect(readOnlyResult.get(first.projectPath)).toEqual(first);
      expect(readOnlyResult.get(second.projectPath)).toEqual(second);
    } finally {
      readOnly.close();
    }
  });
});

describe("statFingerprint", () => {
  it("is stable for unchanged files and changes after a reinstall-style replacement", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-stat-fingerprint-"));
    cleanup.push(root);
    const lib = path.join(root, "node_modules", "typescript", "lib", "lib.es2023.d.ts");
    write(root, "node_modules/typescript/lib/lib.es2023.d.ts", "// lib\n");

    const before = statFingerprint([lib], root);
    expect(statFingerprint([lib], root)).toEqual(before);
    expect(before[0]).toContain("node_modules/typescript/lib/lib.es2023.d.ts:");

    // Simulate reinstalling the same version at a new layout: new content/mtime.
    fs.writeFileSync(lib, "// lib (reinstalled)\n");
    expect(statFingerprint([lib], root)).not.toEqual(before);
  });

  it("reports missing files and relativizes paths under the root only", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-stat-fingerprint-missing-"));
    cleanup.push(root);
    const missing = path.join(root, "node_modules", "typescript", "lib", "lib.es2023.d.ts");
    expect(statFingerprint([missing], root)).toEqual(["lib.es2023.d.ts:missing"]);

    const inside = path.join(root, "lib.d.ts");
    write(root, "lib.d.ts", "x\n");
    expect(statFingerprint([inside], root)[0]).toMatch(/^lib\.d\.ts:/);
  });
});
