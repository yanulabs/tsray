import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import {
  getCallGraph,
  getComponentTree,
  getDeadCode,
  getDependencyGraph,
  getHotspots,
  getModuleOverview,
  getReferences,
  getSymbolMatches,
} from "../src/index/queries.js";
import type {
  EdgeRecord,
  FileImportEdge,
  FileRecord,
  IndexSnapshot,
  SymbolRecord,
} from "../src/index/types.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeSymbol(
  overrides: Partial<SymbolRecord> & Pick<SymbolRecord, "id" | "name" | "file">
): SymbolRecord {
  return {
    kind: "function",
    module: "mod",
    line: 1,
    endLine: 1,
    loc: 1,
    members: 0,
    parentId: null,
    exported: false,
    defaultExport: false,
    isTest: false,
    isGenerated: false,
    isEntrypoint: false,
    directive: null,
    complexity: 1,
    propsType: null,
    signature: "",
    doc: "",
    sigHash: "",
    selfHash: "",
    depHash: "",
    contentHash: "",
    eligible: true,
    sourcePreview: "",
    ...overrides,
  };
}

function makeFile(filePath: string, overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    path: filePath,
    module: overrides.module ?? "mod",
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

function makeSnapshot(input: {
  root?: string;
  symbols?: SymbolRecord[];
  edges?: EdgeRecord[];
  files?: FileRecord[];
  fileImports?: FileImportEdge[];
  modules?: string[];
}): IndexSnapshot {
  const files = input.files ?? [];
  const symbols = input.symbols ?? [];
  return {
    root: input.root ?? "/nonexistent/tsray-query-fixes",
    projectId: "query-fixes",
    tsconfigPath: "tsconfig.json",
    tsconfigPaths: [],
    projectConfigs: [],
    typescriptVersion: "test",
    indexedAt: "1970-01-01T00:00:00.000Z",
    durationMs: 0,
    symbols: new Map(symbols.map((symbol) => [symbol.id, symbol])),
    edges: input.edges ?? [],
    files: new Map(files.map((file) => [file.path, file])),
    fileImports: input.fileImports ?? [],
    moduleCycles: [],
    warnings: [],
    prodErrors: [],
    filesCount: files.length,
    modules: input.modules ?? [...new Set(files.map((file) => file.module))],
  };
}

function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-query-fixes-"));
  cleanup.push(root);
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "query-fixes-fixture" })
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

function importEdge(overrides: Partial<FileImportEdge> & Pick<FileImportEdge, "fromFile" | "toFile">): FileImportEdge {
  return {
    specifier: "./other",
    line: 1,
    fromModule: "mod",
    toModule: "mod",
    typeOnly: false,
    isTest: false,
    ...overrides,
  };
}

describe("query-layer fixes (#79, #80)", () => {
  it("ignores unused type-only test imports when seeding test reachability", () => {
    const root = createProject({
      "src/helper.ts": `export function compute(n: number): number {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) {
      total += i;
    } else {
      total -= i;
    }
  }
  return total;
}

export function unusedHelper(): number {
  return 1;
}
`,
      "src/helper.test.ts": `import type { unusedHelper } from "./helper";
import { compute } from "./helper";

export function placeholder(): number {
  return compute(1);
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const unusedHelper = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "unusedHelper"
    )!;
    const compute = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "compute"
    )!;
    expect(
      snapshot.edges.some(
        (edge) =>
          edge.kind === "imports" &&
          edge.toId === unusedHelper.id &&
          edge.file === "src/helper.test.ts"
      )
    ).toBe(true);

    const hotspots = getHotspots(snapshot, 100);
    const unusedHotspot = hotspots.find((hotspot) => hotspot.id === unusedHelper.id)!;
    const computeHotspot = hotspots.find((hotspot) => hotspot.id === compute.id)!;
    expect(unusedHotspot.testReachable).toBe(false);
    expect(unusedHotspot.riskScore).toBeCloseTo(
      Number((unusedHelper.complexity * 1.8).toFixed(2))
    );
    expect(computeHotspot.testReachable).toBe(true);
  });

  it("keeps grandparent class overrides alive in dead-code analysis", () => {
    const root = createProject({
      "src/classes.ts": `export class Base {
  overrideMe(): number {
    return 1;
  }
}

export class Mid extends Base {}

export class Leaf extends Mid {
  overrideMe(): number {
    return 2;
  }
}
`,
      "src/index.ts": `import { Leaf } from "./classes";

export function makeLeaf(): Leaf {
  return new Leaf();
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const leaf = [...snapshot.symbols.values()].find((symbol) => symbol.name === "Leaf")!;
    const leafOverride = [...snapshot.symbols.values()].find(
      (symbol) => symbol.parentId === leaf.id && symbol.name === "overrideMe"
    )!;
    expect(leafOverride).toBeDefined();
    const dead = getDeadCode(snapshot, true);
    expect(dead.some((symbol) => symbol.id === leafOverride.id)).toBe(false);
  });

  it("reads full interface source for members beyond the truncated preview", () => {
    const fieldCount = 260;
    const interfaceFields = Array.from(
      { length: fieldCount },
      (_, index) => `  field${String(index).padStart(3, "0")}: string;`
    ).join("\n");
    const classFields = Array.from(
      { length: fieldCount },
      (_, index) => `  field${String(index).padStart(3, "0")} = "";`
    ).join("\n");
    const root = createProject({
      "src/huge.ts": `export interface Huge {
${interfaceFields}
  lateMethod(): string;
}

export class Impl implements Huge {
${classFields}
  lateMethod(): string {
    return "ok";
  }
}
`,
      "src/index.ts": `import { Impl } from "./huge";

export function makeImpl(): Impl {
  return new Impl();
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const huge = [...snapshot.symbols.values()].find((symbol) => symbol.name === "Huge")!;
    const implSymbol = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "Impl"
    )!;
    const lateMethod = [...snapshot.symbols.values()].find(
      (symbol) => symbol.parentId === implSymbol.id && symbol.name === "lateMethod"
    )!;
    expect(huge.sourcePreview).not.toContain("lateMethod");
    expect(lateMethod).toBeDefined();
    const dead = getDeadCode(snapshot, true);
    expect(dead.some((symbol) => symbol.id === lateMethod.id)).toBe(false);
  });

  it("filters module hotspots by module before slicing", () => {
    const symbols: SymbolRecord[] = [];
    for (let index = 0; index < 1000; index++) {
      symbols.push(
        makeSymbol({
          id: `sym:src/big.ts#f${index}`,
          name: `f${index}`,
          file: "src/big.ts",
          module: "big",
          complexity: 10,
        })
      );
    }
    const small = makeSymbol({
      id: "sym:src/small.ts#tiny",
      name: "tiny",
      file: "src/small.ts",
      module: "small",
      complexity: 1,
    });
    symbols.push(small);
    const snapshot = makeSnapshot({
      symbols,
      files: [
        makeFile("src/big.ts", { module: "big" }),
        makeFile("src/small.ts", { module: "small" }),
      ],
      modules: ["big", "small"],
    });
    expect(getHotspots(snapshot, 1000).some((hotspot) => hotspot.module === "small")).toBe(
      false
    );
    const overview = getModuleOverview(snapshot, "small");
    expect(overview.hotspots.map((hotspot) => hotspot.id)).toEqual([small.id]);
  });

  it("sorts references before applying the limit", () => {
    const target = makeSymbol({
      id: "sym:src/target.ts#target",
      name: "target",
      file: "src/target.ts",
    });
    const z = makeSymbol({ id: "sym:src/z.ts#z", name: "z", file: "src/z.ts" });
    const m = makeSymbol({ id: "sym:src/m.ts#m", name: "m", file: "src/m.ts" });
    const a = makeSymbol({ id: "sym:src/a.ts#a", name: "a", file: "src/a.ts" });
    const snapshot = makeSnapshot({
      symbols: [target, z, m, a],
      edges: [
        { fromId: z.id, toId: target.id, kind: "calls", file: "src/z.ts", line: 10 },
        { fromId: m.id, toId: target.id, kind: "calls", file: "src/m.ts", line: 5 },
        { fromId: a.id, toId: target.id, kind: "calls", file: "src/a.ts", line: 20 },
        { fromId: a.id, toId: target.id, kind: "calls", file: "src/a.ts", line: 2 },
      ],
    });
    const references = getReferences(snapshot, target.id, { limit: 2 });
    expect(references.map((reference) => `${reference.file}:${reference.line}`)).toEqual([
      "src/a.ts:2",
      "src/a.ts:20",
    ]);
  });

  it("tracks visited call-graph nodes across levels and caps component trees", () => {
    const a = makeSymbol({ id: "sym:src/graph.ts#A", name: "A", file: "src/graph.ts" });
    const b = makeSymbol({ id: "sym:src/graph.ts#B", name: "B", file: "src/graph.ts" });
    const c = makeSymbol({ id: "sym:src/graph.ts#C", name: "C", file: "src/graph.ts" });
    const cycle = makeSnapshot({
      symbols: [a, b, c],
      edges: [
        { fromId: a.id, toId: b.id, kind: "calls", file: "src/graph.ts", line: 1 },
        { fromId: b.id, toId: c.id, kind: "calls", file: "src/graph.ts", line: 2 },
        { fromId: c.id, toId: a.id, kind: "calls", file: "src/graph.ts", line: 3 },
      ],
    });
    const callGraph = getCallGraph(cycle, a.id, { depth: 6 });
    expect(callGraph.nodes.map((node) => node.id).sort()).toEqual(
      [a.id, b.id, c.id].sort()
    );
    expect(callGraph.edges).toHaveLength(3);
    expect(callGraph.truncated).toBe(false);

    const root = makeSymbol({
      id: "sym:src/tree.ts#Root",
      name: "Root",
      file: "src/tree.ts",
      kind: "component",
    });
    const children = Array.from({ length: 2100 }, (_, index) =>
      makeSymbol({
        id: `sym:src/tree.ts#Child${index}`,
        name: `Child${index}`,
        file: "src/tree.ts",
        kind: "component",
        line: index + 2,
      })
    );
    const tree = makeSnapshot({
      symbols: [root, ...children],
      edges: children.map((child, index) => ({
        fromId: root.id,
        toId: child.id,
        kind: "renders" as const,
        file: "src/tree.ts",
        line: index + 2,
      })),
    });
    const componentTree = getComponentTree(tree, root.id, { depth: 1 });
    expect(componentTree.nodes).toHaveLength(2000);
    expect(componentTree.truncated).toBe(true);
  });

  it("aggregates file dependency edges, excludes tests, and handles unknown roots", () => {
    const snapshot = makeSnapshot({
      files: [
        makeFile("src/a.ts", { module: "a" }),
        makeFile("src/b.ts", { module: "b" }),
        makeFile("src/a.test.ts", { module: "a", isTest: true }),
      ],
      modules: ["a", "b"],
      fileImports: [
        importEdge({
          fromFile: "src/a.ts",
          toFile: "src/b.ts",
          line: 1,
          fromModule: "a",
          toModule: "b",
        }),
        importEdge({
          fromFile: "src/a.ts",
          toFile: "src/b.ts",
          line: 2,
          fromModule: "a",
          toModule: "b",
        }),
        importEdge({
          fromFile: "src/b.ts",
          toFile: "src/a.ts",
          line: 1,
          fromModule: "b",
          toModule: "a",
        }),
        importEdge({
          fromFile: "src/a.test.ts",
          toFile: "src/a.ts",
          fromModule: "a",
          toModule: "a",
          isTest: true,
        }),
      ],
    });
    const fileGraph = getDependencyGraph(snapshot, { scope: "file" });
    expect(fileGraph.nodes.map((node) => node.id).sort()).toEqual([
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(fileGraph.edges).toEqual([
      { from: "src/a.ts", to: "src/b.ts", weight: 2 },
      { from: "src/b.ts", to: "src/a.ts", weight: 1 },
    ]);
    expect(fileGraph.nodes.find((node) => node.id === "src/a.ts")).toMatchObject({
      module: "a",
      fan_in: 1,
      fan_out: 1,
    });

    const missingFileRoot = getDependencyGraph(snapshot, {
      scope: "file",
      root: "src/missing.ts",
    });
    expect(missingFileRoot).toEqual({
      scope: "file",
      nodes: [],
      edges: [],
      rank: [],
    });
    const missingModuleRoot = getDependencyGraph(snapshot, {
      root: "missing-module",
    });
    expect(missingModuleRoot.nodes).toEqual([]);
    expect(missingModuleRoot.edges).toEqual([]);
  });

  it("ranks exact-case symbol matches ahead of case-insensitive matches", () => {
    const lower = makeSymbol({
      id: "sym:src/a.ts#user",
      name: "user",
      file: "src/a.ts",
      line: 1,
    });
    const exact = makeSymbol({
      id: "sym:src/z.ts#User",
      name: "User",
      file: "src/z.ts",
      line: 2,
    });
    const snapshot = makeSnapshot({
      symbols: [lower, exact],
      files: [makeFile("src/a.ts"), makeFile("src/z.ts")],
    });
    expect(getSymbolMatches(snapshot, "User", 10).map((symbol) => symbol.name)).toEqual([
      "User",
      "user",
    ]);
    expect(getSymbolMatches(snapshot, "User", 1).map((symbol) => symbol.name)).toEqual([
      "User",
    ]);
  });
});
