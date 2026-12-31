#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";

const root = path.resolve(import.meta.dirname, "..");
const COUNT_KEYS = ["files", "modules", "symbols", "edges"];

function usage() {
  return `Usage: npm run bench -- [options]

Compare tsray built from a base git ref with the working tree on a generated
synthetic monorepo (no private repository required).

Options:
  --base <ref>       Git ref to compare against (default: HEAD)
  --packages <N>     Number of workspace packages in the synthetic monorepo (default: 8)
  --runs <N>         Measurement runs per build (default: 3)
  --threshold <P>    Warn when median cold/warm index regresses by more than P% (default: 20)
  --keep             Keep the temporary monorepo and checkouts for inspection
  --help             Show this help

Each run measures "tsray version" startup, a cold "index" with a fresh cache
directory, and a warm "index" reusing that cache. Base and working-tree runs
alternate. If file, module, symbol, or edge counts differ between builds, the
benchmark exits with an error.
`;
}

function parseArgs(argv) {
  const options = {
    base: "HEAD",
    packages: 8,
    runs: 3,
    threshold: 20,
    keep: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      throw new Error(`Unknown argument: ${arg}`);
    }
    const equals = arg.indexOf("=");
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const nextValue = () => {
      if (inline !== undefined) return inline;
      index += 1;
      const value = argv[index];
      if (value === undefined) throw new Error(`Missing value for ${name}`);
      return value;
    };
    switch (name) {
      case "--base":
        options.base = nextValue();
        break;
      case "--packages":
        options.packages = parsePositiveInteger(name, nextValue());
        break;
      case "--runs":
        options.runs = parsePositiveInteger(name, nextValue());
        break;
      case "--threshold":
        options.threshold = Number(nextValue());
        if (!Number.isFinite(options.threshold) || options.threshold < 0) {
          throw new Error(`--threshold must be a non-negative number`);
        }
        break;
      case "--keep":
        if (inline !== undefined) throw new Error(`--keep does not take a value`);
        options.keep = true;
        break;
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${name}`);
    }
  }
  return options;
}

function parsePositiveInteger(flag, value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function npmInvocation(args) {
  const npmCli = process.env.npm_execpath;
  if (npmCli) {
    return { command: process.execPath, args: [npmCli, ...args], shell: false };
  }
  if (process.platform === "win32") {
    // Node >= 22 refuses to spawn .cmd files without a shell (EINVAL).
    return { command: "npm.cmd", args, shell: true };
  }
  return { command: "npm", args, shell: false };
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(
      `Command failed (${result.status ?? "signal"}): ${command} ${args.join(" ")}` +
        (output ? `\n${output}` : "")
    );
  }
  return result;
}

function runNpm(args, cwd) {
  const { command, args: commandArgs, shell } = npmInvocation(args);
  return runCommand(command, commandArgs, shell ? { cwd, shell } : { cwd });
}

function git(args, options = {}) {
  const result = spawnSync("git", args, {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : String(result.stderr ?? "");
    throw new Error(
      `git ${args.join(" ")} failed (${result.status ?? "signal"})` +
        (stderr.trim() ? `\n${stderr.trim()}` : "")
    );
  }
  return result;
}

function writeText(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function packageDescriptor(index) {
  const suffix = String(index).padStart(3, "0");
  return { name: `@bench/pkg-${suffix}`, dirName: `pkg-${suffix}` };
}

function generateMonorepo(dir, packageCount) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const packages = Array.from({ length: packageCount }, (_, index) => packageDescriptor(index));

  writeText(
    path.join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "bench-monorepo",
        private: true,
        version: "0.0.0",
        workspaces: ["packages/*"],
      },
      null,
      2
    )}\n`
  );
  writeText(
    path.join(dir, "tsconfig.json"),
    `${JSON.stringify(
      {
        files: [],
        references: packages.map((pkg) => ({ path: `./packages/${pkg.dirName}` })),
      },
      null,
      2
    )}\n`
  );

  for (let index = 0; index < packageCount; index += 1) {
    const pkg = packages[index];
    const packageDir = path.join(dir, "packages", pkg.dirName);
    const dependencyIndexes = [];
    if (index > 0) dependencyIndexes.push(index - 1);
    if (index > 1) dependencyIndexes.push(index - 2);
    const dependencies = dependencyIndexes.map((depIndex) => packages[depIndex]);

    writeText(
      path.join(packageDir, "package.json"),
      `${JSON.stringify(
        {
          name: pkg.name,
          private: true,
          version: "0.0.0",
          main: "./src/index.ts",
          ...(dependencies.length > 0
            ? {
                dependencies: Object.fromEntries(
                  dependencies.map((dependency) => [dependency.name, "workspace:*"])
                ),
              }
            : {}),
        },
        null,
        2
      )}\n`
    );

    const compilerOptions = {
      composite: true,
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    };
    if (dependencies.length > 0) {
      compilerOptions.baseUrl = ".";
      compilerOptions.paths = Object.fromEntries(
        dependencies.map((dependency) => [
          dependency.name,
          [`../${dependency.dirName}/src/index.ts`],
        ])
      );
    }
    const tsconfig = {
      compilerOptions,
      ...(dependencies.length > 0
        ? {
            references: dependencies.map((dependency) => ({
              path: `../${dependency.dirName}/tsconfig.json`,
            })),
          }
        : {}),
      include: ["src"],
    };
    writeText(path.join(packageDir, "tsconfig.json"), `${JSON.stringify(tsconfig, null, 2)}\n`);

    writeText(
      path.join(packageDir, "src", "model.ts"),
      [
        "export interface EntityModel {",
        "  id: string;",
        "  label: string;",
        "  weight: number;",
        "}",
        "",
        "export class EntityRecord implements EntityModel {",
        "  constructor(",
        "    readonly id: string,",
        "    readonly label: string,",
        "    readonly weight: number,",
        "  ) {}",
        "",
        "  describe(): string {",
        "    return this.id + ':' + this.label + ':' + this.weight;",
        "  }",
        "}",
        "",
      ].join("\n")
    );

    const serviceLines = [];
    if (index > 1) {
      serviceLines.push(
        `import { createService as createLegacyService } from "${packages[index - 2].name}";`
      );
    }
    if (index > 0) {
      serviceLines.push(
        `import { createService as createUpstreamService, ServiceRegistry as UpstreamRegistry } from "${packages[index - 1].name}";`
      );
    }
    serviceLines.push(
      'import { EntityRecord, type EntityModel } from "./model.js";',
      "",
      "export function createService(label: string, count: number): EntityModel[] {"
    );
    if (index > 0) {
      serviceLines.push(
        '  const upstream = createUpstreamService(label + "-upstream", Math.max(1, count - 1));'
      );
    }
    if (index > 1) {
      serviceLines.push('  const legacy = createLegacyService(label + "-legacy", 1);');
    }
    serviceLines.push(
      "  const items: EntityModel[] = [];",
      "  for (let index = 0; index < count; index += 1) {",
      '    items.push(new EntityRecord(label + "-" + index, label, index + 1));',
      "  }",
      "  return items;"
    );
    if (index > 0) {
      serviceLines.pop();
      serviceLines.push(
        ...(index > 1 ? ["  return [...legacy, ...upstream, ...items];"] : ["  return [...upstream, ...items];"])
      );
    }
    serviceLines.push("}", "");
    if (index === 0) {
      serviceLines.push(
        "export class ServiceRegistry {",
        "  private readonly entries = new Map<string, EntityModel[]>();",
        "",
        "  register(label: string, count: number): void {",
        "    this.entries.set(label, createService(label, count));",
        "  }",
        "",
        "  list(): EntityModel[] {",
        "    return [...this.entries.values()].flat();",
        "  }",
        "}",
        ""
      );
    } else {
      serviceLines.push(
        "export class ServiceRegistry extends UpstreamRegistry {",
        "  private readonly local = new Map<string, EntityModel[]>();",
        "",
        "  register(label: string, count: number): void {",
        "    super.register(label, count);",
        "    this.local.set(label, createService(label, count));",
        "  }",
        "",
        "  localList(): EntityModel[] {",
        "    return [...this.local.values()].flat();",
        "  }",
        "}",
        ""
      );
    }
    writeText(path.join(packageDir, "src", "service.ts"), serviceLines.join("\n"));
    writeText(
      path.join(packageDir, "src", "index.ts"),
      ['export * from "./model.js";', 'export * from "./service.js";', ""].join("\n")
    );
  }
  return dir;
}

function spawnTimed(command, args, options) {
  const start = performance.now();
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  const ms = performance.now() - start;
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(
      `Command failed (${result.status ?? "signal"}): ${command} ${args.join(" ")}` +
        (output ? `\n${output}` : "")
    );
  }
  return { ms, stdout: result.stdout, stderr: result.stderr };
}

function runIndex(cliPath, repoDir, env) {
  const result = spawnTimed(
    process.execPath,
    [cliPath, "index", repoDir, "--json"],
    { cwd: repoDir, env }
  );
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Could not parse "index --json" output from ${cliPath}: ${String(error)}`,
      { cause: error }
    );
  }
  const counts = {};
  for (const key of COUNT_KEYS) {
    if (!Number.isInteger(payload[key])) {
      throw new Error(
        `"index --json" output from ${cliPath} is missing integer count "${key}"`
      );
    }
    counts[key] = payload[key];
  }
  return { ms: result.ms, counts };
}

function measureOnce(buildDir, cacheDir, repoDir) {
  const cliPath = path.join(buildDir, "dist", "cli", "index.js");
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Missing built CLI at ${cliPath}`);
  }
  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  const env = { ...process.env, TSRAY_CACHE_DIR: cacheDir };
  delete env.TSRAY_DB;
  try {
    const version = spawnTimed(process.execPath, [cliPath, "version"], {
      cwd: repoDir,
      env,
    });
    const cold = runIndex(cliPath, repoDir, env);
    const warm = runIndex(cliPath, repoDir, env);
    return {
      version: version.ms,
      cold: cold.ms,
      warm: warm.ms,
      counts: cold.counts,
      warmCounts: warm.counts,
    };
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

function compareCounts(left, right) {
  return COUNT_KEYS.filter((key) => left[key] !== right[key]);
}

function describeDiff(left, right, leftLabel, rightLabel) {
  return compareCounts(left, right)
    .map(
      (key) =>
        `${key}: ${leftLabel}=${left[key]} ${rightLabel}=${right[key]}`
    )
    .join(", ");
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle];
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  return { median: median(values), min: Math.min(...values) };
}

function formatMs(value) {
  return `${value.toFixed(1)}ms`;
}

function formatDelta(base, work) {
  if (base === 0) return "n/a";
  const percent = ((work - base) / base) * 100;
  return `${percent >= 0 ? "+" : ""}${percent.toFixed(1)}%`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  if (!fs.existsSync(path.join(root, "node_modules"))) {
    throw new Error(`Missing node_modules in ${root}; run "npm ci" first.`);
  }
  const baseCommit = git(["rev-parse", "--verify", `${options.base}^{commit}`], {
    encoding: "utf8",
  }).stdout.trim();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-bench-"));
  let baseDir = null;
  let worktreeAdded = false;
  let nodeModulesLinked = false;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (options.keep) {
      process.stderr.write(`[bench] kept temporary directory: ${tmpRoot}\n`);
      return;
    }
    if (nodeModulesLinked && baseDir) {
      const linkPath = path.join(baseDir, "node_modules");
      try {
        if (process.platform === "win32") {
          // Windows junctions are directory links; rmdir detaches the link
          // without recursing into the shared node_modules target.
          fs.rmdirSync(linkPath);
        } else {
          fs.unlinkSync(linkPath);
        }
      } catch (error) {
        if (error.code !== "ENOENT") {
          process.stderr.write(
            `[bench] warning: could not remove ${linkPath}: ${error instanceof Error ? error.message : String(error)}\n`
          );
        }
      }
    }
    if (worktreeAdded && baseDir) {
      const result = spawnSync("git", ["worktree", "remove", "--force", baseDir], {
        cwd: root,
        encoding: "utf8",
      });
      if (result.status !== 0) {
        fs.rmSync(baseDir, { recursive: true, force: true });
        spawnSync("git", ["worktree", "prune"], { cwd: root });
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  let handlingSignal = false;
  const handleSignal = (signal) => {
    if (handlingSignal) return;
    handlingSignal = true;
    process.stderr.write(`\n[bench] received ${signal}, cleaning up...\n`);
    try {
      cleanup();
    } catch (error) {
      process.stderr.write(
        `[bench] cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`
      );
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  try {
    process.stderr.write(`[bench] generating synthetic monorepo (${options.packages} packages)...\n`);
    const repoDir = generateMonorepo(path.join(tmpRoot, "monorepo"), options.packages);

    process.stderr.write("[bench] building working tree...\n");
    runNpm(["run", "build"], root);

    process.stderr.write(`[bench] preparing base ${options.base} (${baseCommit.slice(0, 10)})...\n`);
    baseDir = path.join(tmpRoot, "base");
    git(["worktree", "add", "--detach", "--quiet", baseDir, baseCommit], {
      encoding: "utf8",
    });
    worktreeAdded = true;

    const baseLock = spawnSync("git", ["show", `${baseCommit}:package-lock.json`], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    });
    const workingLock = fs.readFileSync(path.join(root, "package-lock.json"));
    const locksMatch =
      baseLock.status === 0 &&
      Buffer.isBuffer(baseLock.stdout) &&
      baseLock.stdout.equals(workingLock);
    if (locksMatch) {
      fs.symlinkSync(
        path.join(root, "node_modules"),
        path.join(baseDir, "node_modules"),
        process.platform === "win32" ? "junction" : "dir"
      );
      nodeModulesLinked = true;
    } else {
      process.stderr.write("[bench] base lockfile differs; installing base dependencies...\n");
      runNpm(["ci", "--prefer-offline", "--no-audit", "--no-fund"], baseDir);
    }
    runNpm(["run", "build"], baseDir);

    const results = {
      base: { version: [], cold: [], warm: [] },
      work: { version: [], cold: [], warm: [] },
    };
    let baseCounts = null;
    let workCounts = null;

    const recordCounts = (buildName, sample, runLabel) => {
      const counts = sample.counts;
      const warmDiff = describeDiff(counts, sample.warmCounts, "cold", "warm");
      if (warmDiff) {
        throw new Error(`Cold and warm index counts differ for ${buildName} ${runLabel}: ${warmDiff}`);
      }
      if (buildName === "base") {
        if (baseCounts) {
          const diff = describeDiff(baseCounts, counts, "previous", runLabel);
          if (diff) throw new Error(`Base build counts changed between runs: ${diff}`);
        } else {
          baseCounts = counts;
        }
        if (workCounts) {
          const diff = describeDiff(baseCounts, workCounts, "base", "working");
          if (diff) throw new Error(`Build output mismatch between base and working tree: ${diff}`);
        }
      } else {
        if (workCounts) {
          const diff = describeDiff(workCounts, counts, "previous", runLabel);
          if (diff) throw new Error(`Working tree build counts changed between runs: ${diff}`);
        } else {
          workCounts = counts;
        }
        if (baseCounts) {
          const diff = describeDiff(baseCounts, workCounts, "base", "working");
          if (diff) throw new Error(`Build output mismatch between base and working tree: ${diff}`);
        }
      }
    };

    const builds = {
      base: baseDir,
      work: root,
    };

    for (let runIndex = 0; runIndex < options.runs; runIndex += 1) {
      const runNumber = runIndex + 1;
      const order = runIndex % 2 === 0 ? ["base", "work"] : ["work", "base"];
      for (const buildName of order) {
        const cacheDir = path.join(tmpRoot, `cache-${buildName}-${runNumber}`);
        const sample = measureOnce(builds[buildName], cacheDir, repoDir);
        recordCounts(buildName, sample, `run ${runNumber}`);
        results[buildName].version.push(sample.version);
        results[buildName].cold.push(sample.cold);
        results[buildName].warm.push(sample.warm);
        process.stderr.write(
          `[bench] run ${runNumber}/${options.runs} ${buildName.padEnd(4)} ` +
            `version=${formatMs(sample.version)} cold=${formatMs(sample.cold)} warm=${formatMs(sample.warm)}\n`
        );
      }
    }

    const baseSummary = Object.fromEntries(
      Object.entries(results.base).map(([key, values]) => [key, summarize(values)])
    );
    const workSummary = Object.fromEntries(
      Object.entries(results.work).map(([key, values]) => [key, summarize(values)])
    );

    const metrics = [
      ["version", "version"],
      ["cold", "cold index"],
      ["warm", "warm index"],
    ];
    const header =
      `${"metric".padEnd(12)} ${"base median".padStart(13)} ${"work median".padStart(13)} ` +
      `${"delta".padStart(9)} ${"base min".padStart(11)} ${"work min".padStart(11)} ${"delta".padStart(9)}`;
    process.stdout.write("\n");
    process.stdout.write(`Base: ${options.base} (${baseCommit.slice(0, 10)})\n`);
    process.stdout.write(`Working tree: ${root}\n`);
    process.stdout.write(
      `Synthetic monorepo: ${options.packages} packages, ` +
        `${baseCounts.files} files, ${baseCounts.modules} modules, ` +
        `${baseCounts.symbols} symbols, ${baseCounts.edges} edges\n`
    );
    process.stdout.write(
      `Runs: ${options.runs} per build (alternating), fresh cache directory per run\n\n`
    );
    process.stdout.write(`${header}\n${"-".repeat(header.length)}\n`);
    for (const [key, label] of metrics) {
      const base = baseSummary[key];
      const work = workSummary[key];
      process.stdout.write(
        `${label.padEnd(12)} ${formatMs(base.median).padStart(13)} ${formatMs(work.median).padStart(13)} ` +
          `${formatDelta(base.median, work.median).padStart(9)} ${formatMs(base.min).padStart(11)} ` +
          `${formatMs(work.min).padStart(11)} ${formatDelta(base.min, work.min).padStart(9)}\n`
      );
    }

    const regressions = [];
    for (const key of ["cold", "warm"]) {
      const baseMedian = baseSummary[key].median;
      const workMedian = workSummary[key].median;
      if (baseMedian === 0) continue;
      const percent = ((workMedian - baseMedian) / baseMedian) * 100;
      if (percent > options.threshold) regressions.push({ key, percent });
    }
    process.stdout.write("\n");
    if (regressions.length > 0) {
      const message = regressions
        .map(
          ({ key, percent }) =>
            `${key} index median regressed ${percent.toFixed(1)}% (threshold ${options.threshold}%)`
        )
        .join("; ");
      process.stdout.write(`WARNING: ${message}\n`);
      if (process.env.GITHUB_ACTIONS === "true") {
        process.stdout.write(`::warning title=Benchmark regression::${message}\n`);
      }
    } else {
      process.stdout.write(
        `No cold/warm median regression above ${options.threshold}%.\n`
      );
    }
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    cleanup();
  }
}

main().catch((error) => {
  process.stderr.write(
    `[bench] error: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});
