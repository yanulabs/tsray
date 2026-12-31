import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DualCacheStore, resolveDbPaths } from "../src/cache/store.js";
import { createContext } from "../src/cli/command-context.js";
import { handleDb } from "../src/cli/commands/db-command.js";
import { handleDiff } from "../src/cli/commands/diff-command.js";
import { assertTrackedConfigsDiscovered, runArchitecturalDiff } from "../src/cli/diff.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import {
  loadConfig,
  parseWorkspaceScopeEnv,
  resolveProject,
} from "../src/util/paths.js";

const cleanup: string[] = [];

afterEach(() => {
  for (const directory of cleanup.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function git(repo: string, args: string[]): void {
  execFileSync("git", args, {
    cwd: repo,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "tsray test",
      GIT_AUTHOR_EMAIL: "tsray@example.com",
      GIT_COMMITTER_NAME: "tsray test",
      GIT_COMMITTER_EMAIL: "tsray@example.com",
    },
  });
}

function withEnv<T>(
  updates: Partial<Record<"TSRAY_WORKSPACE_SCOPE" | "TSRAY_DIFF_SEED", string | undefined>>,
  action: () => T
): T {
  const keys = Object.keys(updates) as Array<keyof typeof updates>;
  const previous = new Map<string, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return action();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createWorkspaceFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-workspace-scope-optout-"));
  cleanup.push(root);
  write(root, "package.json", JSON.stringify({ name: "scope-fixture", private: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
  write(
    root,
    "tsconfig.json",
    JSON.stringify({ files: [], references: [{ path: "./packages/app" }] })
  );
  write(root, "packages/app/package.json", JSON.stringify({ name: "@scope/app", private: true }));
  write(
    root,
    "packages/app/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
      },
      include: ["src"],
    })
  );
  write(
    root,
    "packages/app/src/index.ts",
    "export function appValue(): number { return 1; }\n"
  );
  write(
    root,
    "vendor/extra/package.json",
    JSON.stringify({ name: "vendor-extra", private: true })
  );
  write(
    root,
    "vendor/extra/tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
      },
      include: ["src"],
    })
  );
  write(
    root,
    "vendor/extra/src/index.ts",
    "export function vendorValue(): number { return 2; }\n"
  );
  return fs.realpathSync(root);
}

function relativeConfigs(root: string, workspaceScope?: boolean): string[] {
  return resolveProject(root, { workspace: true, workspaceScope }).tsconfigPaths.map((file) =>
    path.relative(root, file).replace(/\\/g, "/")
  );
}

describe("workspace scope opt-out (#67)", () => {
  it("supports explicit, environment, and config opt-outs with CLI > env > config > default precedence", () => {
    const root = createWorkspaceFixture();
    withEnv({ TSRAY_WORKSPACE_SCOPE: undefined }, () => {
      expect(loadConfig(root).workspaceScope).toBe(true);
      expect(resolveProject(root, { workspace: true }).workspaceScope).toBe(true);
      const scoped = relativeConfigs(root);
      expect(scoped).toContain("tsconfig.json");
      expect(scoped).toContain("packages/app/tsconfig.json");
      expect(scoped).not.toContain("vendor/extra/tsconfig.json");

      const explicit = resolveProject(root, { workspace: true, workspaceScope: false });
      expect(explicit.workspaceScope).toBe(false);
      expect(
        explicit.tsconfigPaths.map((file) => path.relative(root, file).replace(/\\/g, "/"))
      ).toContain("vendor/extra/tsconfig.json");
    });

    for (const value of ["off", "false", "OFF"]) {
      withEnv({ TSRAY_WORKSPACE_SCOPE: value }, () => {
        expect(parseWorkspaceScopeEnv(value)).toBe(false);
        const project = resolveProject(root, { workspace: true });
        expect(project.workspaceScope).toBe(false);
        expect(
          project.tsconfigPaths.map((file) => path.relative(root, file).replace(/\\/g, "/"))
        ).toContain("vendor/extra/tsconfig.json");
      });
    }

    withEnv({ TSRAY_WORKSPACE_SCOPE: undefined }, () => {
      write(root, "tsray.json", JSON.stringify({ workspaceScope: false }));
      expect(loadConfig(root).workspaceScope).toBe(false);
      const configured = resolveProject(root, { workspace: true });
      expect(configured.workspaceScope).toBe(false);
      expect(
        configured.tsconfigPaths.map((file) => path.relative(root, file).replace(/\\/g, "/"))
      ).toContain("vendor/extra/tsconfig.json");

      withEnv({ TSRAY_WORKSPACE_SCOPE: "on" }, () => {
        const envOverride = resolveProject(root, { workspace: true });
        expect(envOverride.workspaceScope).toBe(true);
        expect(relativeConfigs(root)).not.toContain("vendor/extra/tsconfig.json");
      });

      withEnv({ TSRAY_WORKSPACE_SCOPE: "off" }, () => {
        const optionOverride = resolveProject(root, { workspace: true, workspaceScope: true });
        expect(optionOverride.workspaceScope).toBe(true);
        expect(
          optionOverride.tsconfigPaths.map((file) =>
            path.relative(root, file).replace(/\\/g, "/")
          )
        ).not.toContain("vendor/extra/tsconfig.json");
      });
    });

    withEnv({ TSRAY_WORKSPACE_SCOPE: "off" }, () => {
      const optionOverride = resolveProject(root, { workspace: true, workspaceScope: true });
      expect(optionOverride.workspaceScope).toBe(true);
    });

    expect(() => parseWorkspaceScopeEnv("sometimes")).toThrow("Invalid TSRAY_WORKSPACE_SCOPE");
  });

  it("threads the opt-out through TsReactIndexer and the shared CLI context", () => {
    const root = createWorkspaceFixture();
    withEnv({ TSRAY_WORKSPACE_SCOPE: undefined }, () => {
      const scoped = new TsReactIndexer(root, { workspace: true, parallel: false });
      expect(scoped.workspaceScope).toBe(true);
      expect(
        scoped.tsconfigPaths.map((file) => path.relative(root, file).replace(/\\/g, "/"))
      ).not.toContain("vendor/extra/tsconfig.json");

      const all = new TsReactIndexer(root, {
        workspace: true,
        parallel: false,
        workspaceScope: false,
      });
      expect(all.workspaceScope).toBe(false);
      const snapshot = all.buildIndex({ fullDiagnostics: true });
      expect(snapshot.files.has("vendor/extra/src/index.ts")).toBe(true);
      expect(snapshot.files.has("packages/app/src/index.ts")).toBe(true);

      const contextAll = createContext(root, {
        db: ":memory:",
        workspace: true,
        "all-configs": true,
      });
      try {
        expect(contextAll.indexer.workspaceScope).toBe(false);
        expect(
          contextAll.indexer.tsconfigPaths.map((file) =>
            path.relative(root, file).replace(/\\/g, "/")
          )
        ).toContain("vendor/extra/tsconfig.json");
      } finally {
        contextAll.store.close();
      }

      const contextScoped = createContext(root, {
        db: ":memory:",
        workspace: true,
        "all-configs": false,
      });
      try {
        expect(contextScoped.indexer.workspaceScope).toBe(true);
        expect(
          contextScoped.indexer.tsconfigPaths.map((file) =>
            path.relative(root, file).replace(/\\/g, "/")
          )
        ).not.toContain("vendor/extra/tsconfig.json");
      } finally {
        contextScoped.store.close();
      }

      write(root, "tsray.json", JSON.stringify({ workspaceScope: false }));
      const configured = new TsReactIndexer(root, { workspace: true, parallel: false });
      expect(configured.workspaceScope).toBe(false);
      expect(
        configured.tsconfigPaths.map((file) => path.relative(root, file).replace(/\\/g, "/"))
      ).toContain("vendor/extra/tsconfig.json");

      withEnv({ TSRAY_WORKSPACE_SCOPE: "off" }, () => {
        const envAll = new TsReactIndexer(root, { workspace: true, parallel: false });
        expect(envAll.workspaceScope).toBe(false);
      });
    });
  });

  it("invalidates project cache entries and snapshot digests when switching modes", () => {
    const root = createWorkspaceFixture();
    const database = path.join(root, "cache.db");
    const run = (workspaceScope?: boolean) => {
      const indexer = new TsReactIndexer(root, {
        workspace: true,
        parallel: false,
        workspaceScope,
      });
      const store = new DualCacheStore(indexer.root, indexer.projectId, {
        overrideDb: database,
      });
      indexer.setProjectCache(store);
      try {
        const snapshot = indexer.buildIndex({ fullDiagnostics: true });
        store.syncWorking(snapshot);
        return snapshot;
      } finally {
        store.close();
      }
    };

    const scoped = run();
    expect(scoped.files.has("vendor/extra/src/index.ts")).toBe(false);
    expect(scoped.files.has("packages/app/src/index.ts")).toBe(true);
    expect(scoped.projectMetrics).toMatchObject({
      projects_total: 1,
      projects_cached: 0,
      projects_rebuilt: 1,
    });

    const all = run(false);
    expect(all.files.has("vendor/extra/src/index.ts")).toBe(true);
    expect(all.projectMetrics).toMatchObject({
      projects_total: 2,
      projects_cached: 0,
      projects_rebuilt: 2,
    });

    const scopedAgain = run();
    expect(scopedAgain.files.has("vendor/extra/src/index.ts")).toBe(false);
    expect(scopedAgain.projectMetrics).toMatchObject({
      projects_total: 1,
      projects_cached: 0,
      projects_rebuilt: 1,
    });
    expect(scoped.graphDigest).not.toBe(all.graphDigest);
  });

  it("includes workspace scope in snapshot digests even when the file graph matches", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-workspace-digest-"));
    cleanup.push(root);
    write(root, "package.json", JSON.stringify({ name: "digest-fixture", private: true }));
    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
        },
        include: ["src"],
      })
    );
    write(root, "src/index.ts", "export const value = 1;\n");

    const scoped = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const all = new TsReactIndexer(root, { parallel: false, workspaceScope: false }).buildIndex({
      fullDiagnostics: true,
    });
    expect([...all.files.keys()]).toEqual([...scoped.files.keys()]);
    expect(all.graphDigest).not.toBe(scoped.graphDigest);
  });

  it("honors --all-configs for db path project selection", () => {
    const root = createWorkspaceFixture();
    withEnv({ TSRAY_WORKSPACE_SCOPE: undefined }, () => {
      const output: string[] = [];
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
        chunk: string | Uint8Array
      ) => {
        output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
        return true;
      }) as typeof process.stdout.write);
      try {
        handleDb(["path", root], {
          workspace: true,
          summaries: true,
          "all-configs": true,
        });
      } finally {
        spy.mockRestore();
      }
      const all = resolveProject(root, { workspace: true, workspaceScope: false });
      expect(output.join("")).toBe(`${resolveDbPaths(root, all.projectId).summaryPath}\n`);
    });
  });

  it("runs architectural diff and base worktree validation in both modes", () => {
    const repo = createWorkspaceFixture();
    write(
      repo,
      "tsconfig-base.json",
      JSON.stringify({ compilerOptions: { strict: true } })
    );
    git(repo, ["init", "-q"]);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "base"]);

    withEnv({ TSRAY_DIFF_SEED: "0", TSRAY_WORKSPACE_SCOPE: undefined }, () => {
      const scoped = runArchitecturalDiff(repo, "HEAD", [], { workspace: true, parallel: false });
      expect(scoped.base.projects).toBe(1);
      expect(scoped.base.files).toBe(1);

      const all = runArchitecturalDiff(repo, "HEAD", [], {
        workspace: true,
        parallel: false,
        workspaceScope: false,
      });
      expect(all.base.projects).toBe(2);
      expect(all.base.files).toBe(2);

      let stdout = "";
      const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
        chunk: string | Uint8Array
      ) => {
        stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        return true;
      }) as typeof process.stdout.write);
      try {
        handleDiff(["HEAD", repo], {
          workspace: true,
          "all-configs": true,
        });
      } finally {
        writeSpy.mockRestore();
      }
      const parsed = JSON.parse(stdout) as { base: { projects: number; files: number } };
      expect(parsed.base.projects).toBe(2);
      expect(parsed.base.files).toBe(2);

      const appConfigs = ["tsconfig.json", "packages/app/tsconfig.json"];
      expect(() =>
        assertTrackedConfigsDiscovered(repo, repo, appConfigs, { workspace: true })
      ).not.toThrow();
      expect(() =>
        assertTrackedConfigsDiscovered(repo, repo, appConfigs, {
          workspace: true,
          workspaceScope: false,
        })
      ).toThrow("vendor/extra/tsconfig.json");
    });
  }, 120_000);
});
