import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/util/paths.js";
import { detectLintRunner, detectTestRunner, detectTypecheckRunner, runCommand } from "../src/tools/runner.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

function temporaryPackage(packageJson: Record<string, unknown>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-runner-"));
  cleanup.push(directory);
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify(packageJson));
  return directory;
}

function temporaryWorkspace(files: Record<string, unknown>): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-runner-workspace-"));
  cleanup.push(directory);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof contents === "string" ? contents : JSON.stringify(contents)
    );
  }
  return directory;
}

describe("tool runner detection", () => {
  it("reports unavailable runners without crashing", () => {
    const config = loadConfig(fixture);
    expect(detectTestRunner(fixture, config).available).toBe(false);
    expect(detectLintRunner(fixture, config).available).toBe(false);
    expect(detectTypecheckRunner(fixture, config).available).toBe(false);
  });

  it("detects package scripts and adds a safe vitest run flag", () => {
    const root = temporaryPackage({
      scripts: { test: "vitest", typecheck: "tsc --noEmit", lint: "eslint ." },
      devDependencies: { vitest: "^5.0.0" },
    });
    const config = loadConfig(root);
    expect(detectTestRunner(root, config).command).toBe("npm run test -- --run");
    expect(detectTestRunner(root, config).source).toBe("package.json#scripts.test");
    expect(detectTypecheckRunner(root, config).command).toBe("npm run typecheck");
    expect(detectLintRunner(root, config).command).toBe("npm run lint");
  });

  it.each([
    { manager: "npm", lockfile: null, prefix: "npm run test -- " },
    { manager: "pnpm", lockfile: "pnpm-lock.yaml", prefix: "pnpm run test " },
    { manager: "yarn", lockfile: "yarn.lock", prefix: "yarn run test " },
    { manager: "bun", lockfile: "bun.lock", prefix: "bun run test " },
  ])("inserts -- only for npm before runner flags ($manager)", ({ lockfile, prefix }) => {
    const vitestRoot = temporaryPackage({
      scripts: { test: "vitest" },
      devDependencies: { vitest: "^5.0.0" },
    });
    const jestRoot = temporaryPackage({
      scripts: { test: "jest" },
      devDependencies: { jest: "^30.0.0" },
    });
    if (lockfile) {
      fs.writeFileSync(path.join(vitestRoot, lockfile), "");
      fs.writeFileSync(path.join(jestRoot, lockfile), "");
    }
    const vitestConfig = loadConfig(vitestRoot);
    const jestConfig = loadConfig(jestRoot);
    expect(detectTestRunner(vitestRoot, vitestConfig, { files: ["test/foo.test.ts"] }).command).toBe(
      `${prefix}--run test/foo.test.ts`
    );
    expect(detectTestRunner(jestRoot, jestConfig, { files: ["test/foo.test.ts"] }).command).toBe(
      `${prefix}--ci --watchAll=false test/foo.test.ts`
    );
  });

  it("honors explicit tsray.json runner commands", () => {
    const root = temporaryPackage({});
    fs.writeFileSync(
      path.join(root, "tsray.json"),
      JSON.stringify({ runner: { test: "node --test", typecheck: "tsc -p tsconfig.json", lint: "biome check ." } })
    );
    const config = loadConfig(root);
    expect(detectTestRunner(root, config).command).toBe("node --test");
    expect(detectTypecheckRunner(root, config).command).toBe("tsc -p tsconfig.json");
    expect(detectLintRunner(root, config).command).toBe("biome check .");
  });

  it("captures command output and exit codes", async () => {
    const success = await runCommand(process.cwd(), 'node -e "console.log(\'ok\')"');
    expect(success.exit_code).toBe(0);
    expect(success.stdout.trim()).toBe("ok");
    expect(success.timed_out).toBe(false);

    const failure = await runCommand(process.cwd(), 'node -e "process.exit(3)"');
    expect(failure.exit_code).toBe(3);
  });

  it("clears the SIGKILL follow-up timer when a timed-out process exits promptly", async () => {
    const killSpy = vi.spyOn(process, "kill");
    try {
      const result = await runCommand(
        process.cwd(),
        "node -e \"process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)\"",
        100
      );
      expect(result.timed_out).toBe(true);
      const callsAtFinish = killSpy.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const laterSignals = killSpy.mock.calls
        .slice(callsAtFinish)
        .map((call) => call[1]);
      expect(laterSignals).not.toContain("SIGKILL");
    } finally {
      killSpy.mockRestore();
    }
  }, 10_000);

  it("keeps the head and tail of large command output", async () => {
    const result = await runCommand(
      process.cwd(),
      'node -e "process.stdout.write(\'HEAD\' + \'x\'.repeat(250000) + \'TAIL\')"'
    );
    expect(result.exit_code).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.stdout_chars).toBe(250008);
    expect(result.stdout.startsWith("HEAD")).toBe(true);
    expect(result.stdout.endsWith("TAIL")).toBe(true);
    expect(result.stdout.length).toBeLessThan(250008);
  });

  it("routes package-scoped runners through workspace package scripts", () => {
    const root = temporaryWorkspace({
      "package.json": { name: "acme-root", private: true },
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
      "packages/web/package.json": {
        name: "@acme/web",
        scripts: { test: "vitest", typecheck: "tsc --noEmit", lint: "eslint ." },
      },
      "packages/api/package.json": { name: "@acme/api", scripts: { test: "jest" } },
    });
    const config = loadConfig(root);

    expect(detectTestRunner(root, config, { pkg: "@acme/web" })).toMatchObject({
      available: true,
      command: "pnpm --filter @acme/web run test --run",
      source: "package.json#scripts.test",
    });
    expect(detectTestRunner(root, config, { pkg: "@acme/api" }).command).toBe(
      "pnpm --filter @acme/api run test --ci --watchAll=false"
    );
    expect(detectTypecheckRunner(root, config, { pkg: "@acme/web" }).command).toBe(
      "pnpm --filter @acme/web run typecheck"
    );
    expect(
      detectLintRunner(root, config, { pkg: "@acme/web", files: ["src/App.tsx"] }).command
    ).toBe("pnpm --filter @acme/web run lint src/App.tsx");
  });

  it("uses the target package script flags instead of root script flags", () => {
    const root = temporaryWorkspace({
      "package.json": {
        name: "root",
        workspaces: ["packages/*"],
        scripts: { test: "vitest" },
      },
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "packages/web/package.json": { name: "@acme/web", scripts: { test: "jest" } },
    });
    const config = loadConfig(root);
    expect(detectTestRunner(root, config, { pkg: "@acme/web" }).command).toBe(
      "pnpm --filter @acme/web run test --ci --watchAll=false"
    );
  });

  it("refuses root fallback commands when a package filter cannot be scoped", () => {
    const root = temporaryWorkspace({
      "package.json": {
        name: "root",
        workspaces: ["packages/*"],
        devDependencies: { vitest: "^5.0.0", jest: "^30.0.0" },
      },
      "vitest.config.ts": "export default {};\n",
      "eslint.config.js": "export default [];\n",
      "node_modules/.bin/vitest": "#!/bin/sh\nexit 0\n",
      "node_modules/.bin/jest": "#!/bin/sh\nexit 0\n",
      "node_modules/.bin/tsc": "#!/bin/sh\nexit 0\n",
      "node_modules/.bin/eslint": "#!/bin/sh\nexit 0\n",
      "packages/web/package.json": { name: "@acme/web" },
    });
    const config = loadConfig(root);

    expect(detectTestRunner(root, config).available).toBe(true);
    expect(detectTypecheckRunner(root, config).available).toBe(true);
    expect(detectLintRunner(root, config).available).toBe(true);

    const scopedTest = detectTestRunner(root, config, { pkg: "@acme/web" });
    expect(scopedTest).toMatchObject({ available: false, command: null, source: "none" });
    expect(scopedTest.hint).toMatch(/refusing to run the root test fallback/);
    expect(scopedTest.hint).toMatch(/@acme\/web/);

    const scopedTypecheck = detectTypecheckRunner(root, config, { pkg: "@acme/web" });
    expect(scopedTypecheck).toMatchObject({ available: false, command: null });
    expect(scopedTypecheck.hint).toMatch(/refusing to run the root typecheck fallback/);

    const scopedLint = detectLintRunner(root, config, { pkg: "@acme/web" });
    expect(scopedLint).toMatchObject({ available: false, command: null });
    expect(scopedLint.hint).toMatch(/refusing to run the root lint fallback/);

    expect(detectTestRunner(root, config, { pkg: "@acme/missing" }).available).toBe(false);
  });

  it("refuses explicit tsray.json runner commands combined with a package filter", () => {
    const root = temporaryWorkspace({
      "package.json": { name: "root", workspaces: ["packages/*"] },
      "tsray.json": {
        runner: {
          test: "node --test",
          typecheck: "tsc -p tsconfig.json",
          lint: "biome check .",
        },
      },
      "packages/web/package.json": { name: "@acme/web" },
    });
    const config = loadConfig(root);

    expect(detectTestRunner(root, config).command).toBe("node --test");
    expect(detectTypecheckRunner(root, config).command).toBe("tsc -p tsconfig.json");
    expect(detectLintRunner(root, config).command).toBe("biome check .");

    for (const runner of [
      detectTestRunner(root, config, { pkg: "@acme/web" }),
      detectTypecheckRunner(root, config, { pkg: "@acme/web" }),
      detectLintRunner(root, config, { pkg: "@acme/web" }),
    ]) {
      expect(runner).toMatchObject({ available: false, command: null });
      expect(runner.hint).toMatch(/Cannot apply package filter "@acme\/web"/);
    }
  });

  it("avoids duplicate --run flags for vitest run and supports scoped files and workspace packages", () => {
    const root = temporaryPackage({
      scripts: { test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint ." },
      devDependencies: { vitest: "^5.0.0" },
    });
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const config = loadConfig(root);

    expect(detectTestRunner(root, config).command).toBe("pnpm run test");
    expect(
      detectTestRunner(root, config, { files: ["test/foo.test.ts"], pkg: "@scope/web" }).command
    ).toBe("pnpm --filter @scope/web run test test/foo.test.ts");
    expect(
      detectLintRunner(root, config, { files: ["src/index.ts"] }).command
    ).toBe("pnpm run lint src/index.ts");
    expect(
      detectTypecheckRunner(root, config, { pkg: "@scope/web" }).command
    ).toBe("pnpm --filter @scope/web run typecheck");

    expect(() => detectTestRunner(root, config, { files: ["../escape.test.ts"] })).toThrow(
      /escapes project root/
    );
    expect(() => detectTestRunner(root, config, { pkg: "bad;rm -rf /" })).toThrow(
      /Invalid package filter/
    );
  });
});
