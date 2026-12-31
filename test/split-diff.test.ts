import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assembleDiffResult,
  computeFailedGates,
  diffBreakingApi,
  diffCycles,
  diffDeadCode,
  diffUntestedHotspots,
  type DiffChanges,
} from "../src/cli/diff/changes.js";
import { GitDiffError } from "../src/cli/diff/errors.js";
import {
  cleanupDiffWorktree,
  normalizeBaseIndexerOptions,
  openDiffSeedCache,
  validateDiffGitBase,
} from "../src/cli/diff/session.js";
import type { EdgeRecord, FileRecord, IndexSnapshot, SymbolRecord } from "../src/index/types.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const directory of cleanup.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function symbol(
  id: string,
  overrides: Partial<SymbolRecord> = {}
): SymbolRecord {
  const name = id.split("#").at(-1) ?? id;
  return {
    id,
    name,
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

function file(
  filePath: string,
  overrides: Partial<FileRecord> = {}
): FileRecord {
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

function snapshot(input: {
  symbols?: SymbolRecord[];
  files?: FileRecord[];
  edges?: EdgeRecord[];
  moduleCycles?: string[][];
} = {}): IndexSnapshot {
  const files = input.files ?? [file("src/index.ts")];
  return {
    root: "/repo",
    projectId: "project",
    tsconfigPath: "tsconfig.json",
    tsconfigPaths: ["tsconfig.json"],
    projectConfigs: [],
    typescriptVersion: "5.9.3",
    indexedAt: "2026-01-01T00:00:00.000Z",
    durationMs: 0,
    symbols: new Map((input.symbols ?? []).map((item) => [item.id, item])),
    edges: input.edges ?? [],
    files: new Map(files.map((item) => [item.path, item])),
    fileImports: [],
    moduleCycles: input.moduleCycles ?? [],
    warnings: [],
    prodErrors: [],
    filesCount: files.length,
    modules: [...new Set(files.map((item) => item.module))],
  };
}

function emptyChanges(): DiffChanges {
  return {
    newCycles: [],
    resolvedCycles: [],
    breakingApi: [],
    addedExports: [],
    newDeadCode: [],
    resolvedDeadCode: [],
    newUntestedHotspots: [],
  };
}

describe("#64 split architectural diff phases", () => {
  it("identifies new and resolved module cycles", () => {
    const base = snapshot({ moduleCycles: [["a", "b", "a"], ["x", "y", "x"]] });
    const head = snapshot({ moduleCycles: [["a", "b", "a"], ["c", "d", "c"]] });
    expect(diffCycles(base, head)).toEqual({
      newCycles: [["c", "d", "c"]],
      resolvedCycles: [["x", "y", "x"]],
    });
  });

  it("reports removed, changed, and added exports while ignoring tests and private symbols", () => {
    const removed = symbol("sym:src/index.ts#removed", { line: 4 });
    const changed = symbol("sym:src/index.ts#changed", {
      line: 4,
      sigHash: "old-sig",
    });
    const same = symbol("sym:src/index.ts#same");
    const becamePrivate = symbol("sym:src/index.ts#becamePrivate");
    const privateRemoved = symbol("sym:src/index.ts#privateRemoved", {
      exported: false,
    });
    const testRemoved = symbol("sym:src/index.ts#testRemoved", {
      isTest: true,
    });
    const base = snapshot({
      symbols: [
        removed,
        changed,
        same,
        becamePrivate,
        privateRemoved,
        testRemoved,
      ],
    });

    const headRemoved = symbol("sym:src/other.ts#added", {
      file: "src/other.ts",
      line: 9,
    });
    const headTestAdded = symbol("sym:src/other.ts#testAdded", {
      isTest: true,
    });
    const head = snapshot({
      symbols: [
        symbol(changed.id, { file: "src/other.ts", line: 7, sigHash: "new-sig" }),
        same,
        symbol(becamePrivate.id, { exported: false }),
        headRemoved,
        headTestAdded,
      ],
    });

    expect(diffBreakingApi(base, head)).toEqual({
      breakingApi: [
        {
          id: removed.id,
          name: "removed",
          kind: "function",
          file: "src/index.ts",
          line: 4,
          reason: "removed",
        },
        {
          id: changed.id,
          name: "changed",
          kind: "function",
          file: "src/other.ts",
          line: 7,
          reason: "signature_changed",
        },
        {
          id: becamePrivate.id,
          name: "becamePrivate",
          kind: "function",
          file: "src/index.ts",
          line: 1,
          reason: "removed",
        },
      ],
      addedExports: [
        {
          id: headRemoved.id,
          name: "added",
          kind: "function",
          file: "src/other.ts",
          line: 9,
        },
      ],
    });
  });

  it("reports new and resolved dead code", () => {
    const sharedOrphan = symbol("sym:src/a.ts#sharedOrphan", {
      file: "src/a.ts",
      exported: false,
    });
    const resolvedOrphan = symbol("sym:src/a.ts#resolvedOrphan", {
      file: "src/a.ts",
      line: 5,
      exported: false,
    });
    const exported = symbol("sym:src/a.ts#exported");
    const newOrphan = symbol("sym:src/b.ts#newOrphan", {
      file: "src/b.ts",
      line: 3,
      exported: false,
    });
    const files = [file("src/a.ts"), file("src/b.ts")];
    const base = snapshot({
      symbols: [sharedOrphan, resolvedOrphan, exported],
      files,
    });
    const head = snapshot({
      symbols: [sharedOrphan, exported, newOrphan],
      files,
    });

    expect(diffDeadCode(base, head)).toEqual({
      newDeadCode: [
        {
          id: newOrphan.id,
          name: "newOrphan",
          kind: "function",
          file: "src/b.ts",
          line: 3,
        },
      ],
      resolvedDeadCode: [
        {
          id: resolvedOrphan.id,
          name: "resolvedOrphan",
          kind: "function",
          file: "src/a.ts",
          line: 5,
        },
      ],
    });
  });

  it("reports only new untested high-complexity functions as untested hotspots", () => {
    const oldUntested = symbol("sym:src/index.ts#oldUntested", { complexity: 12 });
    const tested = symbol("sym:src/index.ts#tested", { complexity: 20 });
    const lowComplexity = symbol("sym:src/index.ts#low", { complexity: 3 });
    const testSymbol = symbol("sym:test/index.test.ts#test", {
      file: "test/index.test.ts",
      isTest: true,
    });
    const base = snapshot({
      symbols: [oldUntested, tested, lowComplexity, testSymbol],
      files: [file("src/index.ts"), file("test/index.test.ts", { isTest: true, module: "test" })],
      edges: [
        {
          fromId: testSymbol.id,
          toId: tested.id,
          kind: "calls",
          file: "test/index.test.ts",
          line: 1,
        },
      ],
    });

    const newUntested = symbol("sym:src/index.ts#newUntested", {
      line: 30,
      complexity: 14,
    });
    const newTested = symbol("sym:src/index.ts#newTested", { complexity: 18 });
    const head = snapshot({
      symbols: [
        oldUntested,
        tested,
        lowComplexity,
        testSymbol,
        newUntested,
        newTested,
      ],
      files: [file("src/index.ts"), file("test/index.test.ts", { isTest: true, module: "test" })],
      edges: [
        {
          fromId: testSymbol.id,
          toId: tested.id,
          kind: "calls",
          file: "test/index.test.ts",
          line: 1,
        },
        {
          fromId: testSymbol.id,
          toId: newTested.id,
          kind: "calls",
          file: "test/index.test.ts",
          line: 2,
        },
      ],
    });

    expect(diffUntestedHotspots(base, head)).toEqual([
      {
        id: newUntested.id,
        name: "newUntested",
        complexity: 14,
        file: "src/index.ts",
        line: 30,
        risk_score: Number((newUntested.complexity * 1.8).toFixed(2)),
      },
    ]);
  });

  it("only fails gates that were requested and have findings", () => {
    const changes: DiffChanges = {
      ...emptyChanges(),
      newCycles: [["a", "b", "a"]],
      breakingApi: [
        {
          id: "sym:src/index.ts#api",
          name: "api",
          kind: "function",
          file: "src/index.ts",
          line: 1,
          reason: "removed",
        },
      ],
      newDeadCode: [
        {
          id: "sym:src/index.ts#dead",
          name: "dead",
          kind: "function",
          file: "src/index.ts",
          line: 2,
        },
      ],
      newUntestedHotspots: [
        {
          id: "sym:src/index.ts#hot",
          name: "hot",
          complexity: 12,
          file: "src/index.ts",
          line: 3,
          risk_score: 10,
        },
      ],
    };

    expect(computeFailedGates(["cycles", "dead_code"], changes)).toEqual([
      "cycles",
      "dead_code",
    ]);
    expect(
      computeFailedGates(
        ["cycles", "breaking_api", "dead_code", "untested_hotspots"],
        changes
      )
    ).toEqual(["cycles", "breaking_api", "dead_code", "untested_hotspots"]);
    expect(computeFailedGates(["cycles"], emptyChanges())).toEqual([]);
  });

  it("assembles sorted diff results with non-enumerable index metrics", () => {
    const removedZ = symbol("sym:src/z.ts#removedZ", {
      file: "src/z.ts",
      line: 2,
    });
    const removedA = symbol("sym:src/a.ts#removedA", {
      file: "src/a.ts",
      line: 8,
    });
    const base = snapshot({
      symbols: [removedZ, removedA],
      files: [file("src/z.ts"), file("src/a.ts")],
    });
    const head = snapshot({
      symbols: [],
      files: [file("src/z.ts"), file("src/a.ts")],
    });
    const baseMetrics = {
      projects_total: 1,
      projects_cached: 0,
      projects_rebuilt: 1,
      projects_empty: 0,
      workers_spawned: 0,
      diagnostics_cached: 0,
    };
    const headMetrics = { ...baseMetrics, projects_cached: 1, projects_rebuilt: 0 };
    base.projectMetrics = baseMetrics;
    head.projectMetrics = headMetrics;

    const result = assembleDiffResult(
      {
        baseRef: "base",
        headSha: "head",
        root: "/repo",
        gates: ["breaking_api"],
      },
      base,
      head
    );

    expect(result.base_ref).toBe("base");
    expect(result.head_ref).toBe("head");
    expect(result.root).toBe("/repo");
    expect(result.gates).toEqual(["breaking_api"]);
    expect(result.failed_gates).toEqual(["breaking_api"]);
    expect(result.breaking_api.map((item) => item.file)).toEqual([
      "src/a.ts",
      "src/z.ts",
    ]);
    expect(result.metrics.base).toEqual({
      files: 2,
      symbols: 2,
      edges: 0,
      modules: 1,
      cycles: 0,
      prod_errors: 0,
    });
    expect(result.indexMetrics).toEqual({
      base: baseMetrics,
      head: headMetrics,
    });
    expect(Object.keys(result)).not.toContain("indexMetrics");
  });
});

describe("#64 split architectural diff session helpers", () => {
  it("rebases absolute tsconfig paths inside the head root and preserves options", () => {
    const headRoot = path.join(os.tmpdir(), "tsray-diff-head-root");
    const inside = path.join(headRoot, "tsconfig.app.json");
    const outside = path.join(os.tmpdir(), "other-root", "tsconfig.json");

    const options = {
      workspace: true,
      workspaceScope: false,
      tsconfig: inside,
    };
    const normalized = normalizeBaseIndexerOptions(headRoot, options);
    expect(normalized).toEqual({
      workspace: true,
      workspaceScope: false,
      tsconfig: "tsconfig.app.json",
    });
    expect(options.tsconfig).toBe(inside);

    expect(
      normalizeBaseIndexerOptions(headRoot, { tsconfig: outside })
    ).toEqual({ tsconfig: outside });
    expect(
      normalizeBaseIndexerOptions(headRoot, { tsconfig: "tsconfig.json" })
    ).toEqual({ tsconfig: "tsconfig.json" });
  });

  it("validates the git toplevel, head sha, and base ref early", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-diff-session-"));
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-diff-nongit-"));
    cleanup.push(repo, nonGit);
    fs.writeFileSync(path.join(repo, "index.ts"), "export const value = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=tsray test",
        "-c",
        "user.email=tsray@example.com",
        "commit",
        "-q",
        "-m",
        "base",
      ],
      { cwd: repo }
    );
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();

    expect(validateDiffGitBase(repo, "HEAD")).toEqual({
      gitTop: fs.realpathSync(repo),
      headSha,
    });
    expect(() => validateDiffGitBase(repo, "missing-ref")).toThrow(GitDiffError);
    expect(() => validateDiffGitBase(nonGit, "HEAD")).toThrow(GitDiffError);
  });

  it("respects seed opt-out and in-memory database settings", () => {
    const previousDb = process.env.TSRAY_DB;
    const previousSeed = process.env.TSRAY_DIFF_SEED;
    try {
      delete process.env.TSRAY_DB;
      process.env.TSRAY_DIFF_SEED = "0";
      expect(openDiffSeedCache("/tmp/tsray-diff-seed-root", "project")).toBeNull();

      process.env.TSRAY_DB = ":memory:";
      process.env.TSRAY_DIFF_SEED = "1";
      expect(openDiffSeedCache("/tmp/tsray-diff-seed-root", "project")).toBeNull();

      const database = path.join(os.tmpdir(), "tsray-diff-seed-missing.db");
      process.env.TSRAY_DB = database;
      const seed = openDiffSeedCache("/tmp/tsray-diff-seed-root", "project");
      expect(seed).not.toBeNull();
      seed?.close();
    } finally {
      if (previousDb === undefined) delete process.env.TSRAY_DB;
      else process.env.TSRAY_DB = previousDb;
      if (previousSeed === undefined) delete process.env.TSRAY_DIFF_SEED;
      else process.env.TSRAY_DIFF_SEED = previousSeed;
    }
  });

  it("cleans up temporary directories for added and unadded worktrees", () => {
    const unadded = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-diff-unadded-"));
    fs.writeFileSync(path.join(unadded, "file.txt"), "content");
    cleanupDiffWorktree("/not-a-git-repo", unadded, false);
    expect(fs.existsSync(unadded)).toBe(false);

    const added = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-diff-added-"));
    fs.writeFileSync(path.join(added, "file.txt"), "content");
    cleanupDiffWorktree("/not-a-git-repo", added, true);
    expect(fs.existsSync(added)).toBe(false);
  });
});
