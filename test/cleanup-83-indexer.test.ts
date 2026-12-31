import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { ProjectCacheHasher } from "../src/index/indexer/cache-hasher.js";
import { createAccumulator } from "../src/index/indexer/project-accumulator.js";
import {
  isIndexAccumulator,
  serializeAccumulator,
  toSerializedProjectIndex,
} from "../src/index/indexer/serialize.js";
import type {
  IndexAccumulator,
  ParsedProject,
  SerializedProjectIndex,
} from "../src/index/indexer/types.js";
import type { FileRecord, SymbolRecord } from "../src/index/types.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const root = path.join(path.sep, "repo");
const projectPath = path.join(root, "tsconfig.json");

function symbol(id: string, overrides: Partial<SymbolRecord> = {}): SymbolRecord {
  return {
    id,
    name: id.split("#").at(-1) ?? id,
    kind: "function",
    module: "src",
    file: "src/index.ts",
    line: 1,
    endLine: 2,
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
    signature: "",
    doc: "",
    sigHash: `${id}:sig`,
    selfHash: "",
    depHash: "",
    contentHash: "",
    eligible: true,
    sourcePreview: "",
    ...overrides,
  };
}

function file(filePath: string, overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    path: filePath,
    module: "src",
    loc: 1,
    prodLoc: 1,
    testLoc: 0,
    generated: false,
    isTest: false,
    isEntrypoint: false,
    directive: null,
    exports: 0,
    imports: 0,
    ...overrides,
  };
}

function sampleAccumulator(): IndexAccumulator {
  const accumulator = createAccumulator();
  accumulator.symbols.set(
    "sym:src/index.ts#beta",
    symbol("sym:src/index.ts#beta", { line: 5, sigHash: "sig-b" })
  );
  accumulator.symbols.set(
    "sym:src/index.ts#alpha",
    symbol("sym:src/index.ts#alpha", { line: 1, sigHash: "sig-a" })
  );
  accumulator.files.set("src/index.ts", file("src/index.ts"));
  accumulator.files.set(
    "src/other.ts",
    file("src/other.ts", { module: "lib", exports: 1 })
  );
  accumulator.edges.push(
    {
      fromId: "sym:src/index.ts#alpha",
      toId: "sym:src/index.ts#beta",
      kind: "calls",
      file: "src/index.ts",
      line: 2,
    },
    {
      fromId: "sym:src/index.ts#beta",
      toId: "sym:src/index.ts#alpha",
      kind: "calls",
      file: "src/index.ts",
      line: 6,
    }
  );
  accumulator.fileImports.push(
    {
      fromFile: "src/index.ts",
      toFile: "src/other.ts",
      specifier: "./other",
      line: 1,
      fromModule: "src",
      toModule: "lib",
      typeOnly: false,
      isTest: false,
    },
    {
      fromFile: "src/other.ts",
      toFile: "src/index.ts",
      specifier: "./index",
      line: 1,
      fromModule: "lib",
      toModule: "src",
      typeOnly: true,
      isTest: false,
    }
  );
  accumulator.warnings.push({
    file: "src/index.ts",
    line: 1,
    code: 1,
    message: "warn",
    isTest: false,
  });
  accumulator.prodErrors.push({
    file: "src/index.ts",
    line: 2,
    code: 2,
    message: "error",
    isTest: false,
  });
  accumulator.modules.add("src");
  accumulator.modules.add("lib");
  return accumulator;
}

describe("#83 shared accumulator serialization", () => {
  it("serializes accumulator entries without losing order or fields", () => {
    const accumulator = sampleAccumulator();
    const serialized = serializeAccumulator(accumulator, projectPath);

    expect(serialized.projectPath).toBe(projectPath);
    expect(serialized.symbols).toEqual([...accumulator.symbols]);
    expect(serialized.symbols.map(([id]) => id)).toEqual([
      "sym:src/index.ts#beta",
      "sym:src/index.ts#alpha",
    ]);
    expect(serialized.edges).toEqual(accumulator.edges);
    expect(serialized.fileImports).toEqual(accumulator.fileImports);
    expect(serialized.files).toEqual([...accumulator.files]);
    expect(serialized.files.map(([filePath]) => filePath)).toEqual([
      "src/index.ts",
      "src/other.ts",
    ]);
    expect(serialized.warnings).toEqual(accumulator.warnings);
    expect(serialized.prodErrors).toEqual(accumulator.prodErrors);
    expect(serialized.modules).toEqual(["src", "lib"]);
  });

  it("normalizes accumulator and serialized inputs through shared helpers", () => {
    const accumulator = sampleAccumulator();
    const serialized = serializeAccumulator(accumulator, projectPath);

    expect(isIndexAccumulator(accumulator)).toBe(true);
    expect(isIndexAccumulator(serialized)).toBe(false);
    expect(toSerializedProjectIndex(serialized, projectPath)).toBe(serialized);
    expect(toSerializedProjectIndex(accumulator, projectPath)).toEqual(serialized);
  });

  it("creates identical cache entries and output hashes for both input shapes", () => {
    const accumulator = sampleAccumulator();
    const serialized = serializeAccumulator(accumulator, projectPath);
    const hasher = new ProjectCacheHasher(root, new Map());
    const manifest = {
      staticFingerprint: "static",
      files: [["tsconfig.json", 1, 2, 3] as [string, number, number, number]],
      sourceHashes: [["tsconfig.json", "source-hash"] as [string, string]],
    };

    const fromAccumulator = hasher.createProjectCacheEntry(
      projectPath,
      "input-hash",
      accumulator,
      manifest
    );
    const fromSerialized = hasher.createProjectCacheEntry(
      projectPath,
      "input-hash",
      serialized,
      manifest
    );

    expect(fromAccumulator).toEqual(fromSerialized);
    expect(fromAccumulator.projectPath).toBe("tsconfig.json");
    expect(fromAccumulator.symbols.map((item) => item.id)).toEqual([
      "sym:src/index.ts#beta",
      "sym:src/index.ts#alpha",
    ]);
    expect(fromAccumulator.files.map((item) => item.path)).toEqual([
      "src/index.ts",
      "src/other.ts",
    ]);
    expect(fromAccumulator.modules).toEqual(["src", "lib"]);
    expect(fromAccumulator.sourceManifest).toEqual(manifest);
    expect(
      hasher.createProjectCacheEntry(projectPath, "input-hash", serialized)
        .sourceManifest
    ).toBeUndefined();
    expect(fromAccumulator.outputHash).toBe(
      hasher.computeProjectOutputHash(accumulator)
    );
    expect(fromAccumulator.outputHash).toBe(
      hasher.computeProjectOutputHash(serialized)
    );
  });

  it("computes canonical output hashes independent of array order", () => {
    const accumulator = sampleAccumulator();
    const serialized = serializeAccumulator(accumulator, projectPath);
    const hasher = new ProjectCacheHasher(root, new Map());
    const reversed: SerializedProjectIndex = {
      ...serialized,
      symbols: [...serialized.symbols].reverse(),
      edges: [...serialized.edges].reverse(),
      fileImports: [...serialized.fileImports].reverse(),
      files: [...serialized.files].reverse(),
      modules: [...serialized.modules].reverse(),
    };

    expect(hasher.computeProjectOutputHash(reversed)).toBe(
      hasher.computeProjectOutputHash(accumulator)
    );
  });

  it("uses shared serialization for worker indexes and local project batches", () => {
    type IndexerInternals = {
      activeProjects: ParsedProject[];
      indexProjectLocal(
        project: ParsedProject,
        fullDiagnostics: boolean
      ): IndexAccumulator;
      runProjects(
        projects: ParsedProject[],
        fullDiagnostics: boolean
      ): {
        results: Map<string, SerializedProjectIndex>;
        workersSpawned: number;
      };
    };
    const projectOf = (indexer: TsReactIndexer): ParsedProject => {
      const project = (indexer as unknown as IndexerInternals).activeProjects[0];
      if (!project) throw new Error("fixture has no active project");
      return project;
    };

    const local = new TsReactIndexer(fixture, { parallel: false });
    const localProject = projectOf(local);
    const expected = serializeAccumulator(
      (local as unknown as IndexerInternals).indexProjectLocal(localProject, true),
      localProject.path
    );

    const worker = new TsReactIndexer(fixture, { parallel: false });
    const workerProject = projectOf(worker);
    expect(worker.buildProjectIndex(workerProject.path, true)).toEqual(expected);

    const batch = new TsReactIndexer(fixture, { parallel: false });
    const batchProject = projectOf(batch);
    const result = (batch as unknown as IndexerInternals).runProjects(
      [batchProject],
      true
    );
    expect(result.workersSpawned).toBe(0);
    expect(result.results.get(batchProject.path)).toEqual(expected);
  });
});
