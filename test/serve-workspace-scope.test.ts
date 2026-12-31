import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({
  indexer: null as { tsconfigPaths: string[]; workspaceScope: boolean } | null,
}));

vi.mock("../src/mcp/server.js", () => ({
  startServe: vi.fn(
    async (controller: {
      indexer: { tsconfigPaths: string[]; workspaceScope: boolean };
    }) => {
      captured.indexer = controller.indexer;
    }
  ),
}));

import { handleServe } from "../src/cli/commands/serve.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function createWorkspaceFixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-serve-scope-"));
  cleanup.push(root);
  write(root, "package.json", JSON.stringify({ name: "serve-scope", private: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
  write(root, "tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./packages/app" }] }));
  write(root, "packages/app/package.json", JSON.stringify({ name: "@serve/app", private: true }));
  write(
    root,
    "packages/app/tsconfig.json",
    JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
  );
  write(root, "packages/app/src/index.ts", "export const app = 1;\n");
  write(root, "vendor/extra/package.json", JSON.stringify({ name: "vendor-extra", private: true }));
  write(
    root,
    "vendor/extra/tsconfig.json",
    JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
  );
  write(root, "vendor/extra/src/index.ts", "export const vendor = 2;\n");
  return fs.realpathSync(root);
}

function relativeConfigs(indexer: { tsconfigPaths: string[] }, root: string): string[] {
  return indexer.tsconfigPaths.map((file) =>
    path.relative(root, file).replace(/\\/g, "/")
  );
}

describe("serve workspace scope options", () => {
  it("honors --all-configs when constructing the serve indexer", async () => {
    const root = createWorkspaceFixture();
    captured.indexer = null;
    await handleServe([root], {
      workspace: true,
      "all-configs": true,
      db: ":memory:",
      "log-level": "off",
      "no-watch": true,
    });
    const allIndexer = captured.indexer as {
      tsconfigPaths: string[];
      workspaceScope: boolean;
    } | null;
    expect(allIndexer?.workspaceScope).toBe(false);
    expect(relativeConfigs(allIndexer!, root)).toContain("vendor/extra/tsconfig.json");

    captured.indexer = null;
    await handleServe([root], {
      workspace: true,
      "all-configs": false,
      db: ":memory:",
      "log-level": "off",
      "no-watch": true,
    });
    const scopedIndexer = captured.indexer as {
      tsconfigPaths: string[];
      workspaceScope: boolean;
    } | null;
    expect(scopedIndexer?.workspaceScope).toBe(true);
    expect(relativeConfigs(scopedIndexer!, root)).not.toContain(
      "vendor/extra/tsconfig.json"
    );
  });
});
