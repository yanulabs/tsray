import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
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
