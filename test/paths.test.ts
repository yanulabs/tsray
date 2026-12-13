import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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
