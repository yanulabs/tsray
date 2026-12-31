import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { TsrayConfig } from "../index/types.js";
import { matchesAny } from "../util/glob.js";
import { detectPackageManager, type PackageManager } from "../util/package-manager.js";
import { readJsonFile, toPosix } from "../util/paths.js";

export interface RunnerScope {
  files?: readonly string[];
  pkg?: string;
}

export interface RunnerCommand {
  available: boolean;
  command: string | null;
  source: string;
  hint?: string;
}

export interface CommandResult {
  command: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  stdout_chars: number;
  stderr_chars: number;
  truncated: boolean;
}

const MAX_OUTPUT = 200_000;
const HEAD_OUTPUT = 140_000;
const TAIL_OUTPUT = 60_000;

class CapturedOutput {
  private head = "";
  private tail = "";
  private totalChars = 0;
  private truncated = false;

  append(text: string): void {
    this.totalChars += text.length;
    if (!this.truncated) {
      this.head += text;
      if (this.head.length > MAX_OUTPUT) {
        this.truncated = true;
        this.tail = this.head.slice(-TAIL_OUTPUT);
        this.head = this.head.slice(0, HEAD_OUTPUT);
      }
      return;
    }
    this.tail = `${this.tail}${text}`.slice(-TAIL_OUTPUT);
  }

  value(): string {
    if (!this.truncated) return this.head;
    const omitted = Math.max(0, this.totalChars - this.head.length - this.tail.length);
    return `${this.head}\n… [${omitted} characters truncated]…\n${this.tail}`;
  }

  get chars(): number {
    return this.totalChars;
  }

  get isTruncated(): boolean {
    return this.truncated;
  }
}

export async function runCommand(
  cwd: string,
  command: string,
  timeoutMs = 15 * 60 * 1000
): Promise<CommandResult> {
  const started = Date.now();
  return await new Promise((resolve) => {
    const isWindows = process.platform === "win32";
    const child = isWindows
      ? spawn("cmd.exe", ["/d", "/s", "/c", command], {
          cwd,
          env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn("/bin/sh", ["-c", command], {
          cwd,
          detached: true,
          env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
          stdio: ["ignore", "pipe", "pipe"],
        });

    const terminate = (signal: NodeJS.Signals): void => {
      if (!child.pid) return;
      if (isWindows) {
        try {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
          }).unref();
          return;
        } catch {
          // Fall back to direct child kill.
        }
      } else {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Fall back to killing the shell directly.
        }
      }
      child.kill(signal);
    };

    let timedOut = false;
    let settled = false;
    const stdout = new CapturedOutput();
    const stderr = new CapturedOutput();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout.append(chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.append(chunk.toString("utf8"));
    });

    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
      killTimer = setTimeout(() => terminate("SIGKILL"), 2000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        command,
        exit_code: exitCode,
        timed_out: timedOut,
        duration_ms: Date.now() - started,
        stdout: stdout.value(),
        stderr: stderr.value(),
        stdout_chars: stdout.chars,
        stderr_chars: stderr.chars,
        truncated: stdout.isTruncated || stderr.isTruncated,
      });
    };

    child.on("error", (error) => {
      stderr.append(String(error));
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export function sanitizeRunnerFiles(root: string, files?: readonly string[]): string[] {
  if (!files || files.length === 0) return [];
  const rootResolved = path.resolve(root);
  const validated: string[] = [];
  for (const raw of files) {
    const trimmed = raw.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) {
      throw new Error(`Invalid file filter: ${JSON.stringify(raw)}`);
    }
    const resolved = path.resolve(rootResolved, trimmed);
    const relative = path.relative(rootResolved, resolved);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`File filter escapes project root: ${JSON.stringify(raw)}`);
    }
    validated.push(toPosix(relative));
  }
  return validated;
}

export function sanitizePackageFilter(pkg?: string): string | undefined {
  if (!pkg) return undefined;
  const trimmed = pkg.trim();
  if (!trimmed) return undefined;
  if (!/^[@A-Za-z0-9._/-]+$/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid package filter: ${JSON.stringify(pkg)}`);
  }
  return trimmed;
}

function scriptCommand(manager: PackageManager, script: string, pkg?: string): string {
  switch (manager) {
    case "pnpm":
      return pkg ? `pnpm --filter ${quote(pkg)} run ${script}` : `pnpm run ${script}`;
    case "yarn":
      return pkg ? `yarn workspace ${quote(pkg)} run ${script}` : `yarn run ${script}`;
    case "bun":
      return pkg ? `bun --filter ${quote(pkg)} run ${script}` : `bun run ${script}`;
    default:
      return pkg ? `npm --workspace ${quote(pkg)} run ${script}` : `npm run ${script}`;
  }
}

function appendFileArgs(command: string, files: readonly string[], needsSeparator: boolean): string {
  if (files.length === 0) return command;
  const quoted = files.map(quote).join(" ");
  if (needsSeparator && !command.includes(" -- ")) {
    return `${command} -- ${quoted}`;
  }
  return `${command} ${quoted}`;
}

function localBin(root: string, name: string): string | null {
  const binary = path.join(root, "node_modules", ".bin", process.platform === "win32" ? `${name}.cmd` : name);
  return fs.existsSync(binary) ? binary : null;
}

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
}

interface WorkspacePackage {
  dir: string;
  relativeDir: string;
  manifest: PackageJson;
}

const WORKSPACE_IGNORED_DIRS = new Set(["node_modules", ".git"]);

function readPackage(root: string): PackageJson {
  return readJsonFile<PackageJson>(path.join(root, "package.json")) ?? {};
}

function readWorkspacePatterns(root: string, rootPackage: PackageJson): string[] {
  const pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWorkspace)) {
    try {
      const parsed = parseYaml(fs.readFileSync(pnpmWorkspace, "utf8")) as { packages?: unknown } | null;
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.packages)) {
        const patterns = parsed.packages
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter(Boolean);
        if (patterns.length > 0) return patterns;
      }
    } catch {
      // Fall through to package.json#workspaces when the YAML is unreadable.
    }
  }
  const workspaces = rootPackage.workspaces;
  if (Array.isArray(workspaces)) {
    return workspaces.filter((entry): entry is string => typeof entry === "string");
  }
  if (workspaces && typeof workspaces === "object") {
    const packages = (workspaces as { packages?: unknown }).packages;
    if (Array.isArray(packages)) {
      return packages.filter((entry): entry is string => typeof entry === "string");
    }
  }
  return [];
}

function workspacePackageMatcher(patterns: readonly string[]): (relativeDir: string) => boolean {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = (negated ? raw.slice(1) : raw)
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!pattern || pattern === ".") continue;
    (negated ? exclude : include).push(pattern);
  }
  return (relativeDir) => {
    const normalized = relativeDir.replace(/\\/g, "/");
    return matchesAny(include, normalized) && !matchesAny(exclude, normalized);
  };
}

function findWorkspacePackage(
  root: string,
  packageFilter: string,
  rootPackage: PackageJson,
  patterns: readonly string[]
): WorkspacePackage | null {
  const rootResolved = path.resolve(root);
  if (rootPackage.name === packageFilter) {
    return { dir: rootResolved, relativeDir: ".", manifest: rootPackage };
  }
  if (patterns.length === 0) return null;
  const belongsToWorkspace = workspacePackageMatcher(patterns);
  const normalizedFilter = packageFilter.replace(/^\.\//, "").replace(/\/+$/, "");
  let result: WorkspacePackage | null = null;
  const visit = (directory: string, depth: number): void => {
    if (result || depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result) return;
      if (!entry.isDirectory() || WORKSPACE_IGNORED_DIRS.has(entry.name)) continue;
      const child = path.join(directory, entry.name);
      const relativeDir = toPosix(path.relative(rootResolved, child));
      const manifest = readJsonFile<PackageJson>(path.join(child, "package.json"));
      if (
        manifest &&
        belongsToWorkspace(relativeDir) &&
        (manifest.name === packageFilter || relativeDir === normalizedFilter)
      ) {
        result = { dir: child, relativeDir, manifest };
        return;
      }
      visit(child, depth + 1);
    }
  };
  visit(rootResolved, 0);
  return result;
}

interface ResolvedRunnerPackage {
  target: WorkspacePackage | null;
  scripts: Record<string, string>;
  workspace: string | undefined;
}

function resolveRunnerPackage(
  root: string,
  pkgFilter: string | undefined,
  rootPackage: PackageJson
): ResolvedRunnerPackage {
  if (!pkgFilter) {
    return {
      target: null,
      scripts: rootPackage.scripts ?? {},
      workspace: undefined,
    };
  }
  const patterns = readWorkspacePatterns(root, rootPackage);
  const target = findWorkspacePackage(root, pkgFilter, rootPackage, patterns);
  if (!target) {
    if (patterns.length > 0) {
      return { target: null, scripts: {}, workspace: undefined };
    }
    return {
      target: null,
      scripts: rootPackage.scripts ?? {},
      workspace: pkgFilter,
    };
  }
  if (target.relativeDir === ".") {
    return {
      target,
      scripts: target.manifest.scripts ?? {},
      workspace: undefined,
    };
  }
  return {
    target,
    scripts: target.manifest.scripts ?? {},
    workspace: target.manifest.name ?? target.relativeDir,
  };
}

function packageConfigUnavailable(
  pkg: string,
  source: string
): RunnerCommand {
  return {
    available: false,
    command: null,
    source,
    hint: `Cannot apply package filter ${JSON.stringify(pkg)} to ${source}: explicit runner commands are not workspace-scoped. Remove the package filter or configure a package script.`,
  };
}

function packageFallbackUnavailable(
  kind: "test" | "typecheck" | "lint",
  pkg: string,
  target: WorkspacePackage | null,
  scriptNames: readonly string[]
): RunnerCommand {
  const scriptList = scriptNames.map((name) => `scripts.${name}`).join(" / ");
  const hint = target
    ? `Workspace package ${pkg} (${target.relativeDir}) does not define ${scriptList}; refusing to run the root ${kind} fallback for a package-scoped request. Add the package script or remove the package filter.`
    : `Workspace package ${pkg} was not found with ${scriptList}; refusing to run the root ${kind} fallback for a package-scoped request. Add the workspace package script or remove the package filter.`;
  return { available: false, command: null, source: "none", hint };
}

export function detectTestRunner(
  root: string,
  config: TsrayConfig,
  scope: RunnerScope = {}
): RunnerCommand {
  const rootPackage = readPackage(root);
  const manager = detectPackageManager(root);
  const files = sanitizeRunnerFiles(root, scope.files);
  const pkgFilter = sanitizePackageFilter(scope.pkg);
  const { target, scripts, workspace } = resolveRunnerPackage(
    root,
    pkgFilter,
    rootPackage
  );
  const deps = { ...(rootPackage.dependencies ?? {}), ...(rootPackage.devDependencies ?? {}) };

  if (config.runner.test) {
    if (pkgFilter) return packageConfigUnavailable(pkgFilter, "tsray.json runner.test");
    return {
      available: true,
      command: appendFileArgs(config.runner.test, files, false),
      source: "tsray.json runner.test",
    };
  }

  if (scripts.test) {
    const script = scripts.test;
    const vitestNeedsRun =
      /\bvitest\b/.test(script) && !/\bvitest\s+run\b/.test(script) && !/--run\b/.test(script);
    const jestNeedsCi =
      /\bjest\b/.test(script) && !/--ci\b/.test(script) && !/--watchAll=false\b/.test(script);
    const flags = vitestNeedsRun ? "--run" : jestNeedsCi ? "--ci --watchAll=false" : "";
    const suffix = flags ? `${manager === "npm" ? " -- " : " "}${flags}` : "";
    const base = `${scriptCommand(manager, "test", workspace)}${suffix}`;
    return {
      available: true,
      command: appendFileArgs(base, files, manager === "npm"),
      source: "package.json#scripts.test",
    };
  }

  if (pkgFilter) {
    return packageFallbackUnavailable("test", pkgFilter, target, ["test"]);
  }

  if (deps.vitest) {
    const bin = localBin(root, "vitest");
    if (bin) {
      return {
        available: true,
        command: appendFileArgs(`${quote(bin)} run`, files, false),
        source: "vitest devDependency",
      };
    }
  }
  if (deps.jest) {
    const bin = localBin(root, "jest");
    if (bin) {
      return {
        available: true,
        command: appendFileArgs(`${quote(bin)} --ci`, files, false),
        source: "jest devDependency",
      };
    }
  }
  if (fs.existsSync(path.join(root, "vitest.config.ts")) || fs.existsSync(path.join(root, "vitest.config.js"))) {
    const bin = localBin(root, "vitest");
    if (bin) {
      return {
        available: true,
        command: appendFileArgs(`${quote(bin)} run`, files, false),
        source: "vitest config",
      };
    }
  }
  if (fs.existsSync(path.join(root, "jest.config.ts")) || fs.existsSync(path.join(root, "jest.config.js"))) {
    const bin = localBin(root, "jest");
    if (bin) {
      return {
        available: true,
        command: appendFileArgs(`${quote(bin)} --ci`, files, false),
        source: "jest config",
      };
    }
  }

  return {
    available: false,
    command: null,
    source: "none",
    hint: "Add a test script to package.json, install vitest/jest, or set runner.test in tsray.json.",
  };
}

export function detectTypecheckRunner(
  root: string,
  config: TsrayConfig,
  scope: Pick<RunnerScope, "pkg"> = {}
): RunnerCommand {
  const rootPackage = readPackage(root);
  const manager = detectPackageManager(root);
  const pkgFilter = sanitizePackageFilter(scope.pkg);
  const { target, scripts, workspace } = resolveRunnerPackage(
    root,
    pkgFilter,
    rootPackage
  );
  if (config.runner.typecheck) {
    if (pkgFilter) return packageConfigUnavailable(pkgFilter, "tsray.json runner.typecheck");
    return { available: true, command: config.runner.typecheck, source: "tsray.json runner.typecheck" };
  }
  const script = scripts.typecheck ? "typecheck" : scripts["type-check"] ? "type-check" : null;
  if (script) {
    return {
      available: true,
      command: scriptCommand(manager, script, workspace),
      source: `package.json#scripts.${script}`,
    };
  }
  if (pkgFilter) {
    return packageFallbackUnavailable("typecheck", pkgFilter, target, ["typecheck", "type-check"]);
  }
  const bin = localBin(root, "tsc");
  if (bin) return { available: true, command: `${quote(bin)} --noEmit`, source: "local tsc" };
  return {
    available: false,
    command: null,
    source: "none",
    hint: "Install typescript or add a typecheck script to package.json.",
  };
}

export function detectLintRunner(
  root: string,
  config: TsrayConfig,
  scope: RunnerScope = {}
): RunnerCommand {
  const rootPackage = readPackage(root);
  const manager = detectPackageManager(root);
  const files = sanitizeRunnerFiles(root, scope.files);
  const pkgFilter = sanitizePackageFilter(scope.pkg);
  const { target, scripts, workspace } = resolveRunnerPackage(
    root,
    pkgFilter,
    rootPackage
  );
  if (config.runner.lint) {
    if (pkgFilter) return packageConfigUnavailable(pkgFilter, "tsray.json runner.lint");
    return {
      available: true,
      command: appendFileArgs(config.runner.lint, files, false),
      source: "tsray.json runner.lint",
    };
  }
  if (scripts.lint) {
    return {
      available: true,
      command: appendFileArgs(scriptCommand(manager, "lint", workspace), files, manager === "npm"),
      source: "package.json#scripts.lint",
    };
  }
  if (pkgFilter) {
    return packageFallbackUnavailable("lint", pkgFilter, target, ["lint"]);
  }
  if (
    fs.existsSync(path.join(root, "biome.json")) ||
    fs.existsSync(path.join(root, "biome.jsonc"))
  ) {
    const bin = localBin(root, "biome");
    if (bin) {
      const target = files.length > 0 ? files.map(quote).join(" ") : ".";
      return { available: true, command: `${quote(bin)} check ${target}`, source: "biome config" };
    }
  }
  if (
    fs.existsSync(path.join(root, "eslint.config.js")) ||
    fs.existsSync(path.join(root, "eslint.config.mjs")) ||
    fs.existsSync(path.join(root, ".eslintrc")) ||
    fs.existsSync(path.join(root, ".eslintrc.json")) ||
    fs.existsSync(path.join(root, ".eslintrc.cjs"))
  ) {
    const bin = localBin(root, "eslint");
    if (bin) {
      const target = files.length > 0 ? files.map(quote).join(" ") : ".";
      return { available: true, command: `${quote(bin)} ${target}`, source: "eslint config" };
    }
  }
  return {
    available: false,
    command: null,
    source: "none",
    hint: "Add a lint script, install eslint, or install biome.",
  };
}

function quote(value: string): string {
  if (!/[\s"'$`\\;&|<>()!?*[\]{}~]/.test(value)) return value;
  if (process.platform === "win32") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
