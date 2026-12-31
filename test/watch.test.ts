import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { DEPENDENCY_CACHE_FILES, TsReactIndexer } from "../src/index/indexer.js";
import { createLanguageService } from "../src/index/indexer/language-service.js";
import { canonicalPath } from "../src/index/indexer/symbol-utils.js";
import { DualCacheStore } from "../src/cache/store.js";
import { IndexController, shouldIgnoreWatchPath } from "../src/index/watch.js";
import type { IndexSnapshot } from "../src/index/types.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("timed out waiting for condition");
}

describe("watcher", () => {
  it("rebuilds after a debounced source change", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-watch-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });

    const indexer = new TsReactIndexer(temporary);
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    const controller = new IndexController(indexer, store);
    try {
      const initial = await controller.rebuild({ fullDiagnostics: true });
      const initialApp = [...initial.symbols.values()].find((symbol) => symbol.name === "App")!;
      const initialIndexedAt = initial.indexedAt;

      controller.startWatch();
      await new Promise((resolve) => setTimeout(resolve, 600));

      const appPath = path.join(temporary, "src/App.tsx");
      fs.writeFileSync(
        appPath,
        fs.readFileSync(appPath, "utf8").replace("label={theme.name}", 'label={`${theme.name} changed`}')
      );

      await waitFor(() => {
        const current = controller.indexer.getLastSnapshot();
        return Boolean(current && current.indexedAt !== initialIndexedAt);
      }, 20_000);

      const updated = await controller.getSnapshot();
      const updatedApp = [...updated.symbols.values()].find((symbol) => symbol.name === "App")!;
      expect(updatedApp.selfHash).not.toBe(initialApp.selfHash);
    } finally {
      await controller.stop();
      store.close();
    }
  }, 40_000);

  it("ignores only repo-relative build/dist/out segments, not ancestor directories", () => {
    const root = path.join(os.tmpdir(), "build", "dist", "my-project");
    expect(shouldIgnoreWatchPath(root, path.join(root, "src", "index.ts"))).toBe(false);
    expect(shouldIgnoreWatchPath(root, root)).toBe(false);
    expect(shouldIgnoreWatchPath(root, path.join(root, "dist", "index.js"))).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  it("getSnapshot awaits an in-flight initial build instead of queueing a duplicate", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-slow-start-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });

    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    const controller = new IndexController(indexer, store);
    try {
      const internals = controller as unknown as {
        executeBuild(options: { fullDiagnostics?: boolean }): Promise<IndexSnapshot>;
      };
      const originalExecute = internals.executeBuild.bind(controller);
      let builds = 0;
      internals.executeBuild = async (options) => {
        builds++;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return originalExecute(options);
      };

      const initial = controller.rebuild({ fullDiagnostics: true });
      const snapshot = await controller.getSnapshot(5);
      expect(builds).toBe(1);
      expect(snapshot.filesCount).toBeGreaterThan(0);
      await initial;
      expect(builds).toBe(1);
    } finally {
      await controller.stop();
      store.close();
    }
  }, 60_000);

  it("cancels a debounce timer and flushes pending files before an explicit rebuild", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-flush-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });

    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    const controller = new IndexController(indexer, store);
    try {
      const events: string[] = [];
      const originalBuild = indexer.buildIndex.bind(indexer);
      indexer.buildIndex = (options) => {
        events.push(`build:${Boolean(options?.fullDiagnostics)}`);
        return originalBuild(options);
      };
      const originalNotify = indexer.notifyFilesChanged.bind(indexer);
      indexer.notifyFilesChanged = (files, reload = false) => {
        events.push(`notify:${files.map((file) => path.basename(file)).join("+")}:${reload}`);
        return originalNotify(files, reload);
      };
      const internals = controller as unknown as {
        pendingFiles: Set<string>;
        needsConfigReload: boolean;
        schedule(): void;
      };
      internals.pendingFiles.add(path.join(temporary, "src/App.tsx"));
      internals.needsConfigReload = true;
      internals.schedule();

      const snapshot = await controller.rebuild({ fullDiagnostics: false });
      expect(snapshot.filesCount).toBeGreaterThan(0);
      expect(events[0]).toBe("notify:App.tsx:true");
      expect(events.filter((event) => event.startsWith("build:"))).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(events.filter((event) => event.startsWith("build:"))).toHaveLength(1);
    } finally {
      await controller.stop();
      store.close();
    }
  }, 60_000);

  it("clears the debounce timer when flushing queued files after a build", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-flush-timer-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });

    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    const controller = new IndexController(indexer, store);
    try {
      const initial = await controller.rebuild({ fullDiagnostics: true });
      const internals = controller as unknown as {
        pendingFiles: Set<string>;
        schedule(): void;
        executeBuild(options: { fullDiagnostics?: boolean }): Promise<IndexSnapshot>;
      };
      let builds = 0;
      const originalNotify = indexer.notifyFilesChanged.bind(indexer);
      indexer.notifyFilesChanged = (files, reload = false) => {
        originalNotify(files, reload);
      };
      internals.executeBuild = async () => {
        builds++;
        if (builds === 1) {
          internals.pendingFiles.add(path.join(temporary, "src/App.tsx"));
          internals.schedule();
        }
        return initial;
      };

      await controller.rebuild();
      expect(builds).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(builds).toBe(2);
    } finally {
      await controller.stop();
      store.close();
    }
  }, 60_000);

  it("watches dependency lockfiles", async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-watch-lock-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });
    const lockPath = path.join(temporary, "pnpm-lock.yaml");
    fs.writeFileSync(lockPath, "lockfileVersion: '9.0'\nimporters: {}\n");
    expect(DEPENDENCY_CACHE_FILES.has("pnpm-lock.yaml")).toBe(true);

    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
    const controller = new IndexController(indexer, store);
    try {
      await controller.rebuild({ fullDiagnostics: true });
      const notified: string[] = [];
      const originalNotify = indexer.notifyFilesChanged.bind(indexer);
      indexer.notifyFilesChanged = (files, reload = false) => {
        notified.push(...files.map((file) => path.basename(file)));
        return originalNotify(files, reload);
      };
      controller.startWatch();
      await new Promise((resolve) => setTimeout(resolve, 500));
      fs.appendFileSync(lockPath, "# touched\n");
      await waitFor(() => notified.includes("pnpm-lock.yaml"), 20_000);
    } finally {
      await controller.stop();
      store.close();
    }
  }, 60_000);

  it("clears script snapshots on config reload and dependency changes", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-script-snapshots-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });
    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const internals = indexer as unknown as { scriptSnapshots: Map<string, unknown> };
    indexer.buildIndex({ fullDiagnostics: true });
    expect(internals.scriptSnapshots.size).toBeGreaterThan(0);
    indexer.notifyFilesChanged([path.join(temporary, "package.json")], true);
    expect(internals.scriptSnapshots.size).toBe(0);

    indexer.buildIndex({ fullDiagnostics: true });
    expect(internals.scriptSnapshots.size).toBeGreaterThan(0);
    indexer.notifyFilesChanged([path.join(temporary, "pnpm-lock.yaml")], false);
    expect(internals.scriptSnapshots.size).toBe(0);
  });

  it("keys language-service snapshots by canonical path across symlinks", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-snapshot-key-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"));
    fs.writeFileSync(path.join(temporary, "src/file.ts"), "export const value = 1;\n");
    fs.symlinkSync("src", path.join(temporary, "alias"), "dir");
    const linkPath = path.join(temporary, "alias/file.ts");
    const realPath = canonicalPath(path.join(temporary, "src/file.ts"));
    const snapshots = new Map<string, { version: string; snapshot: ts.IScriptSnapshot }>();
    const languageService = createLanguageService(
      {
        path: path.join(temporary, "tsconfig.json"),
        options: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        fileNames: [linkPath],
        programFiles: [linkPath],
        ownedFiles: [],
        references: [],
      },
      {
        root: temporary,
        fileVersions: new Map([[realPath, 1]]),
        scriptSnapshots: snapshots,
        documentRegistry: ts.createDocumentRegistry(),
      }
    );
    try {
      languageService.getProgram();
      expect(snapshots.has(realPath)).toBe(true);
      expect(snapshots.has(path.resolve(linkPath))).toBe(false);
    } finally {
      languageService.dispose();
    }
  });

  it("propagates dirty files transitively through reverse imports and persists complete diagnostics", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-bfs-diagnostics-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(path.join(temporary, "package.json"), JSON.stringify({ name: "bfs-fixture" }));
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true },
        include: ["src"],
      })
    );
    fs.writeFileSync(path.join(temporary, "src/c.ts"), "export function make(): number { return 1; }\n");
    fs.writeFileSync(
      path.join(temporary, "src/b.ts"),
      'import { make } from "./c";\nexport { make as b };\n'
    );
    fs.writeFileSync(
      path.join(temporary, "src/a.ts"),
      'import { b } from "./b";\nexport function a(): number { return b(); }\n'
    );
    const database = path.join(temporary, "cache.db");
    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: database });
    indexer.setProjectCache(store);
    try {
      const cold = indexer.buildIndex({ fullDiagnostics: true });
      expect(cold.prodErrors).toEqual([]);
      const cPath = path.join(temporary, "src/c.ts");
      fs.writeFileSync(cPath, 'export function make(): string { return "x"; }\n');
      indexer.notifyFilesChanged([cPath]);
      const incremental = indexer.buildIndex({ fullDiagnostics: false });
      expect(
        incremental.prodErrors.some((error) => error.file === "src/a.ts" && error.code === 2322)
      ).toBe(true);
    } finally {
      store.close();
    }

    const warmIndexer = new TsReactIndexer(temporary, { parallel: false });
    const warmStore = new DualCacheStore(warmIndexer.root, warmIndexer.projectId, { overrideDb: database });
    warmIndexer.setProjectCache(warmStore);
    try {
      const warm = warmIndexer.buildIndex({ fullDiagnostics: false });
      expect(warm.prodErrors.some((error) => error.file === "src/a.ts" && error.code === 2322)).toBe(true);
    } finally {
      warmStore.close();
    }
  }, 60_000);

  it("rediscovers newly added tsconfig project references on config reload", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-reload-refs-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "packages", "a", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ files: [], references: [{ path: "./packages/a" }] })
    );
    fs.writeFileSync(
      path.join(temporary, "packages", "a", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "packages", "a", "src", "index.ts"),
      "export const a = 1;\n"
    );

    const indexer = new TsReactIndexer(temporary, { parallel: false });
    const first = indexer.buildIndex({ fullDiagnostics: true });
    expect([...first.symbols.values()].some((s) => s.name === "a")).toBe(true);
    expect([...first.symbols.values()].some((s) => s.name === "b")).toBe(false);

    fs.mkdirSync(path.join(temporary, "packages", "b", "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "packages", "b", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "packages", "b", "src", "index.ts"),
      "export const b = 2;\n"
    );
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./packages/a" }, { path: "./packages/b" }],
      })
    );

    indexer.notifyFilesChanged([path.join(temporary, "tsconfig.json")], true);
    const second = indexer.buildIndex({ fullDiagnostics: true });
    expect([...second.symbols.values()].some((s) => s.name === "b")).toBe(true);
  });
});
