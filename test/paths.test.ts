import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { canonicalizeTypeText, isEntrypointFile, loadConfig, readPackageEntrypoints, resolveProject } from "../src/util/paths.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import { getHotspots } from "../src/index/queries.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

describe("project metadata", () => {
  it("canonicalizes checkout-specific paths in rendered TypeScript types", () => {
    const root = path.join(os.tmpdir(), "tsray-type-root");
    const rendered = `(): Promise<{ updates: typeof import("${path.join(root, "src/pwa/updates")}") }>`;
    expect(canonicalizeTypeText(rendered, root)).toBe(
      '(): Promise<{ updates: typeof import("src/pwa/updates") }>'
    );
  });

  it("maps package exports from dist back to src entrypoints", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-entry-"));
    cleanup.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/index.ts"), "export const value = 1;\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "entry-fixture",
        main: "./dist/index.js",
        exports: { ".": { import: "./dist/index.js", types: "./dist/index.d.ts" } },
        bin: { cli: "./dist/cli.js" },
      })
    );

    const patterns = readPackageEntrypoints(root);
    expect(patterns.some((pattern) => pattern.startsWith("src/index."))).toBe(true);
    expect(patterns.some((pattern) => pattern.startsWith("src/cli."))).toBe(true);
    expect(isEntrypointFile("src/index.ts", loadConfig(root), patterns)).toBe(true);
    // Worker_threads/web-worker entry files are execution roots even though
    // they are spawned by path string rather than imported.
    expect(isEntrypointFile("src/index/worker.ts", loadConfig(root), patterns)).toBe(true);
    expect(isEntrypointFile("src/features/search/search.worker.ts", loadConfig(root), patterns)).toBe(true);
    expect(isEntrypointFile("src/features/search/service.ts", loadConfig(root), patterns)).toBe(false);
  });

  it("checks concrete package entrypoint paths instead of literal brace globs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-entry-probe-"));
    cleanup.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const value = 1;\n");
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "entry-probe", main: "./src/index.ts" })
    );

    const exists = vi.spyOn(fs, "existsSync");
    let patterns: string[];
    try {
      patterns = readPackageEntrypoints(root);
    } finally {
      exists.mockRestore();
    }
    const probed = exists.mock.calls.map(([target]) => String(target));
    expect(probed.some((target) => target.includes("{") || target.includes("}"))).toBe(false);
    expect(patterns).toContain("src/index.ts");
    expect(patterns).toContain("src/index.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
  });

  it("resolves a workspace root without a root tsconfig", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-workspace-"));
    cleanup.push(root);
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "workspace-fixture", workspaces: ["packages/*"] })
    );
    fs.mkdirSync(path.join(root, "packages", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "packages", "web", "src", "main.ts"), "export const value = 1;\n");
    fs.writeFileSync(
      path.join(root, "packages", "web", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );

    const project = resolveProject(root, { workspace: true });
    expect(project.root).toBe(fs.realpathSync(root));
    expect(project.projectId).toBe("workspace-fixture");
    expect(project.workspace).toBe(true);
    expect(
      project.tsconfigPaths.some((file) => file.endsWith(path.join("packages", "web", "tsconfig.json")))
    ).toBe(true);
  });

  it("resolves solution-style references to config files and directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-references-"));
    cleanup.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "packages", "lib", "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "main.ts"), "export const value = 1;\n");
    fs.writeFileSync(
      path.join(root, "packages", "lib", "src", "index.ts"),
      "export const lib = 1;\n"
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.app.json" }, { path: "./packages/lib" }],
      })
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(root, "packages", "lib", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    );

    const project = resolveProject(root);
    expect(project.tsconfigPaths).toHaveLength(3);
    expect(project.tsconfigPaths.some((file) => file.endsWith("tsconfig.app.json"))).toBe(true);
    expect(
      project.tsconfigPaths.some((file) => file.endsWith(path.join("packages", "lib", "tsconfig.json")))
    ).toBe(true);
  });

  it("discovers only tsconfigs owned by declared workspace packages", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-workspace-scope-"));
    cleanup.push(root);
    const writeProject = (relative: string, manifest: boolean, content = "export const value = 1;\n"): void => {
      const directory = path.join(root, relative);
      fs.mkdirSync(path.join(directory, "src"), { recursive: true });
      if (manifest) {
        fs.writeFileSync(
          path.join(directory, "package.json"),
          JSON.stringify({ name: `@scope/${relative.replace(/[\\/]/g, "-")}`, private: true })
        );
      }
      fs.writeFileSync(
        path.join(directory, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
      );
      fs.writeFileSync(path.join(directory, "src", "index.ts"), content);
    };
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "scoped-workspace", private: true })
    );
    fs.writeFileSync(
      path.join(root, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n  - 'vendor/tools/kept'\n  - '!packages/ignored'\n"
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ files: [], references: [{ path: "./packages/app" }, { path: "./vendor/tools/kept" }] })
    );
    writeProject("packages/app", true);
    writeProject("packages/app/nested", false);
    fs.mkdirSync(path.join(root, "packages/app/config"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "packages/app/config/tsconfig.build.json"),
      JSON.stringify({ compilerOptions: { strict: true }, include: ["../src"] })
    );
    writeProject("packages/ignored", true);
    writeProject("vendor/tools/kept", true);
    writeProject("vendor/tools/dropped", true);
    writeProject("nested-repo/apps/demo", true);

    const project = resolveProject(root, { workspace: true });
    const discovered = project.tsconfigPaths.map((file) =>
      path.relative(project.root, file).replace(/\\/g, "/")
    );
    expect(discovered).toContain("tsconfig.json");
    expect(discovered).toContain("packages/app/tsconfig.json");
    expect(discovered).toContain("packages/app/nested/tsconfig.json");
    expect(discovered).toContain("packages/app/config/tsconfig.build.json");
    expect(discovered).toContain("vendor/tools/kept/tsconfig.json");
    expect(discovered).not.toContain("packages/ignored/tsconfig.json");
    expect(discovered).not.toContain("vendor/tools/dropped/tsconfig.json");
    expect(discovered).not.toContain("nested-repo/apps/demo/tsconfig.json");
    // Discovered paths and referenced project paths must normalize to the same
    // native absolute path so configSet dedupes on Windows.
    expect(new Set(project.tsconfigPaths).size).toBe(project.tsconfigPaths.length);
    expect(project.tsconfigPaths.every((file) => file === path.resolve(file))).toBe(true);
    expect(discovered.filter((file) => file === "packages/app/tsconfig.json")).toHaveLength(1);
  });

  it("honors includeTestConfigs false and config.exclude during workspace discovery", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-workspace-filter-"));
    cleanup.push(root);
    const writeProject = (relative: string, manifest: boolean, tsconfigs: string[]): void => {
      const directory = path.join(root, relative);
      fs.mkdirSync(path.join(directory, "src"), { recursive: true });
      if (manifest) {
        fs.writeFileSync(
          path.join(directory, "package.json"),
          JSON.stringify({ name: `@scope/${relative.replace(/[\\/]/g, "-")}`, private: true })
        );
      }
      for (const name of tsconfigs) {
        fs.writeFileSync(
          path.join(directory, name),
          JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
        );
      }
      fs.writeFileSync(path.join(directory, "src", "index.ts"), "export const value = 1;\n");
    };
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "filtered-workspace", private: true })
    );
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    fs.writeFileSync(
      path.join(root, "tsray.json"),
      JSON.stringify({
        includeTestConfigs: false,
        exclude: ["packages/app/legacy/**"],
      })
    );
    writeProject("packages/app", true, [
      "tsconfig.json",
      "tsconfig.test.json",
      "tsconfig.build.json",
    ]);
    writeProject("packages/app/legacy", false, ["tsconfig.json"]);
    writeProject("vendor/extra", true, ["tsconfig.json"]);

    const project = resolveProject(root, { workspace: true });
    const discovered = project.tsconfigPaths.map((file) =>
      path.relative(project.root, file).replace(/\\/g, "/")
    );
    expect(discovered).toContain("packages/app/tsconfig.json");
    expect(discovered).toContain("packages/app/tsconfig.build.json");
    expect(discovered).not.toContain("packages/app/tsconfig.test.json");
    expect(discovered).not.toContain("packages/app/legacy/tsconfig.json");
    expect(discovered).not.toContain("vendor/extra/tsconfig.json");
  });

  it("discovers sibling tsconfig.test.json and computes test reachability for split-tsconfig repos", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-test-config-"));
    cleanup.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "test"), { recursive: true });
    fs.mkdirSync(path.join(root, "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "split-app" }));
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.test.json"),
      JSON.stringify({ extends: "./tsconfig.json", include: ["src", "test"] })
    );
    fs.writeFileSync(
      path.join(root, "web", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(root, "src", "math.ts"),
      "export function compute(x: number): number { return x > 0 ? x * 2 : -x; }\n"
    );
    fs.writeFileSync(
      path.join(root, "test", "math.test.ts"),
      'import { compute } from "../src/math";\nexport const result = compute(3);\n'
    );
    fs.writeFileSync(path.join(root, "web", "src", "ui.ts"), "export const uiVersion = 1;\n");

    const project = resolveProject(root);
    expect(project.tsconfigPaths.some((file) => file.endsWith("tsconfig.test.json"))).toBe(true);

    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const hotspot = getHotspots(snapshot, 50).find((h) => h.name === "compute");
    expect(hotspot?.testReachable).toBe(true);

    fs.writeFileSync(
      path.join(root, "tsray.json"),
      JSON.stringify({ includeTestConfigs: false, projects: ["web/tsconfig.json"] })
    );
    const configured = resolveProject(root);
    expect(configured.tsconfigPaths.some((file) => file.endsWith("tsconfig.test.json"))).toBe(false);
    expect(configured.tsconfigPaths.some((file) => file.endsWith(path.join("web", "tsconfig.json")))).toBe(true);
  });
});
