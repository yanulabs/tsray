import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { DEFAULT_ENTRYPOINTS, DEFAULT_EXCLUDES, matchesAny } from "./glob.js";
import type { ResolvedProject, TsrayConfig } from "../index/types.js";

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

/** Removes checkout-specific absolute prefixes from TypeScript-rendered types. */
export function canonicalizeTypeText(value: string, root: string): string {
  const absolute = path.resolve(root);
  const posixRoot = toPosix(absolute).replace(/\/+$/, "");
  const nativeRoot = absolute.replace(/[\\/]+$/, "");
  let result = value;
  if (posixRoot) result = result.split(`${posixRoot}/`).join("");
  if (nativeRoot) result = result.split(`${nativeRoot}${path.sep}`).join("");
  return result;
}

export function isSourceFile(file: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(file);
}

export function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function isWorkspaceRoot(dir: string): boolean {
  if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return true;
  const pkg = readJsonFile<{ workspaces?: unknown }>(path.join(dir, "package.json"));
  if (!pkg) return false;
  const workspaces = pkg.workspaces;
  return Array.isArray(workspaces) || (typeof workspaces === "object" && workspaces !== null);
}

function findUp(start: string, predicate: (dir: string) => boolean): string | null {
  let dir = start;
  while (true) {
    if (predicate(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function normalizeRoot(input: string): string {
  const absolute = path.resolve(input || ".");
  const stat = fs.statSync(absolute);
  const dir = stat.isDirectory() ? absolute : path.dirname(absolute);
  return fs.realpathSync(dir);
}

const WORKSPACE_SCOPE_OFF = new Set(["off", "false", "0", "no"]);
const WORKSPACE_SCOPE_ON = new Set(["on", "true", "1", "yes"]);

function parseWorkspaceScopeConfig(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (WORKSPACE_SCOPE_OFF.has(normalized)) return false;
    if (WORKSPACE_SCOPE_ON.has(normalized)) return true;
  }
  return true;
}

/** Parses TSRAY_WORKSPACE_SCOPE; undefined/empty means "not specified". */
export function parseWorkspaceScopeEnv(
  value: string | undefined = process.env.TSRAY_WORKSPACE_SCOPE
): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (WORKSPACE_SCOPE_OFF.has(normalized)) return false;
  if (WORKSPACE_SCOPE_ON.has(normalized)) return true;
  throw new Error(`Invalid TSRAY_WORKSPACE_SCOPE: ${value} (expected on or off)`);
}

/**
 * Resolves workspace scoping with precedence: explicit CLI option > env
 * (TSRAY_WORKSPACE_SCOPE) > tsray config file > default (scoped).
 */
export function resolveWorkspaceScope(
  option: boolean | undefined,
  config: Pick<TsrayConfig, "workspaceScope">,
  environment: string | undefined = process.env.TSRAY_WORKSPACE_SCOPE
): boolean {
  if (option !== undefined) return option;
  const fromEnv = parseWorkspaceScopeEnv(environment);
  if (fromEnv !== undefined) return fromEnv;
  return config.workspaceScope !== false;
}

export function loadConfig(root: string): TsrayConfig {
  const candidates = [
    path.join(root, "tsray.json"),
    path.join(root, "tsray.config.json"),
  ];
  let raw: Record<string, unknown> = {};
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const parsed = readJsonFile<Record<string, unknown>>(candidate);
    if (!parsed) {
      throw new Error(`Invalid JSON in ${candidate}`);
    }
    raw = parsed;
    break;
  }

  const stringArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

  const summaries =
    raw.summaries && typeof raw.summaries === "object"
      ? (raw.summaries as Record<string, unknown>)
      : {};
  const runner =
    raw.runner && typeof raw.runner === "object" ? (raw.runner as Record<string, unknown>) : {};

  return {
    entrypoints: stringArray(raw.entrypoints),
    exclude: stringArray(raw.exclude),
    projects: stringArray(raw.projects),
    includeTestConfigs: typeof raw.includeTestConfigs === "boolean" ? raw.includeTestConfigs : true,
    workspaceScope: parseWorkspaceScopeConfig(raw.workspaceScope),
    projectId: typeof raw.projectId === "string" && raw.projectId.trim() ? raw.projectId.trim() : undefined,
    summaries: {
      promptVersion:
        typeof summaries.promptVersion === "string" && summaries.promptVersion.trim()
          ? summaries.promptVersion.trim()
          : "v1",
    },
    runner: {
      test: typeof runner.test === "string" ? runner.test : undefined,
      typecheck: typeof runner.typecheck === "string" ? runner.typecheck : undefined,
      lint: typeof runner.lint === "string" ? runner.lint : undefined,
    },
  };
}

function readPackageName(root: string): string | null {
  const pkg = readJsonFile<{ name?: string }>(path.join(root, "package.json"));
  return typeof pkg?.name === "string" && pkg.name.trim() ? pkg.name.trim() : null;
}

export function resolveReferencedTsconfig(referencePath: string): string | null {
  const resolved = path.resolve(referencePath);
  if (!fs.existsSync(resolved)) return null;
  const stat = fs.statSync(resolved);
  if (stat.isFile()) return resolved;
  if (!stat.isDirectory()) return null;
  const config = path.join(resolved, "tsconfig.json");
  return fs.existsSync(config) && fs.statSync(config).isFile() ? config : null;
}

function configReferences(configPath: string, seen: Set<string>): string[] {
  const resolved = path.resolve(configPath);
  if (seen.has(resolved)) return [];
  seen.add(resolved);

  const read = ts.readConfigFile(resolved, ts.sys.readFile);
  if (read.error || !read.config) return [];
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(resolved), undefined, resolved);
  const references = (parsed.projectReferences ?? [])
    .map((reference) => resolveReferencedTsconfig(reference.path))
    .filter((reference): reference is string => reference !== null);

  const nested: string[] = [];
  for (const reference of references) {
    nested.push(...configReferences(reference, seen));
  }
  return [...references, ...nested];
}

const SIBLING_TEST_TSCONFIGS = [
  "tsconfig.test.json",
  "tsconfig.spec.json",
  "tsconfig.vitest.json",
  "tsconfig.jest.json",
] as const;

export function isTestTsconfigPath(configPath: string): boolean {
  const base = path.basename(configPath).toLowerCase();
  return /^tsconfig\.(?:test|spec|vitest|jest)\.json$/.test(base);
}

export interface WorkspaceConfigFilterOptions {
  includeTestConfigs?: boolean;
  exclude?: readonly string[];
  /** Apply workspace package ownership rules. Defaults to true. */
  workspaceScope?: boolean;
}

function discoverSiblingTestConfigs(primaryTsconfigPath: string): string[] {
  const directory = path.dirname(primaryTsconfigPath);
  const found: string[] = [];
  for (const name of SIBLING_TEST_TSCONFIGS) {
    const candidate = path.join(directory, name);
    if (candidate !== primaryTsconfigPath && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      found.push(candidate);
    }
  }
  return found;
}

function readWorkspacePatterns(root: string): string[] | null {
  const pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWorkspace)) {
    try {
      const parsed = parseYaml(fs.readFileSync(pnpmWorkspace, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { packages?: unknown }).packages)) {
        const patterns = (parsed as { packages: unknown[] }).packages
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter(Boolean);
        if (patterns.length > 0) return patterns;
      }
    } catch {
      // Fall through to package.json#workspaces when the YAML is unreadable.
    }
  }
  const pkg = readJsonFile<{ workspaces?: unknown }>(path.join(root, "package.json"));
  const workspaces = pkg?.workspaces;
  if (Array.isArray(workspaces)) {
    return workspaces.filter((entry): entry is string => typeof entry === "string");
  }
  if (workspaces && typeof workspaces === "object") {
    const packages = (workspaces as { packages?: unknown }).packages;
    if (Array.isArray(packages)) {
      return packages.filter((entry): entry is string => typeof entry === "string");
    }
  }
  return null;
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

function isWorkspaceOwnedConfig(
  root: string,
  file: string,
  belongsToPackage: (relativeDir: string) => boolean
): boolean {
  const rootAbs = path.resolve(root);
  let directory = path.dirname(path.resolve(file));
  while (true) {
    if (fs.existsSync(path.join(directory, "package.json"))) {
      if (directory === rootAbs) return true;
      const relative = path.relative(rootAbs, directory);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return true;
      return belongsToPackage(toPosix(relative));
    }
    if (directory === rootAbs) return true;
    const parent = path.dirname(directory);
    if (parent === directory) return true;
    directory = parent;
  }
}

/**
 * Shared tsconfig visibility filter for workspace discovery and diff
 * validation: applies config excludes, test-config opt-out, and workspace
 * package ownership rules consistently.
 */
export function createWorkspaceConfigFilter(
  root: string,
  options: WorkspaceConfigFilterOptions = {}
): (file: string) => boolean {
  const rootAbs = path.resolve(root);
  const patterns = readWorkspacePatterns(rootAbs);
  const belongsToPackage =
    patterns && patterns.length > 0 ? workspacePackageMatcher(patterns) : null;
  const includeTestConfigs = options.includeTestConfigs !== false;
  const workspaceScope = options.workspaceScope !== false;
  const exclusions = [...DEFAULT_EXCLUDES, ...(options.exclude ?? [])];
  return (file: string): boolean => {
    const absolute = path.resolve(rootAbs, file);
    const basename = path.basename(absolute);
    if (!basename.startsWith("tsconfig") || !basename.endsWith(".json")) return false;
    const relative = path.relative(rootAbs, absolute);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
    const posix = toPosix(relative);
    if (matchesAny(exclusions, posix)) return false;
    if (!includeTestConfigs && isTestTsconfigPath(absolute)) return false;
    if (workspaceScope && belongsToPackage && !isWorkspaceOwnedConfig(rootAbs, absolute, belongsToPackage)) {
      return false;
    }
    return true;
  };
}

function discoverWorkspaceConfigs(
  root: string,
  config: TsrayConfig,
  workspaceScope: boolean
): string[] {
  const results = ts.sys.readDirectory(
    root,
    [".json"],
    [...DEFAULT_EXCLUDES, "**/.git/**"],
    ["**/tsconfig.json", "**/tsconfig.*.json"],
    12
  );
  const isWorkspaceConfig = createWorkspaceConfigFilter(root, {
    includeTestConfigs: config.includeTestConfigs,
    exclude: config.exclude,
    workspaceScope,
  });
  return results
    .map((file) => path.resolve(file))
    .filter((file) => isWorkspaceConfig(file));
}

/**
 * Resolves a path to the owning project. Supports a single tsconfig, a
 * solution-style root with project references, and pnpm/npm workspace roots.
 */
export function resolveProject(
  inputPath: string,
  options: { tsconfig?: string; workspace?: boolean; workspaceScope?: boolean } = {}
): ResolvedProject {
  const start = normalizeRoot(inputPath);

  let root: string;
  let primaryTsconfigPath: string | null = null;

  if (options.tsconfig) {
    primaryTsconfigPath = path.resolve(start, options.tsconfig);
    if (!fs.existsSync(primaryTsconfigPath)) {
      throw new Error(`tsconfig not found: ${primaryTsconfigPath}`);
    }
    root = fs.realpathSync(path.dirname(primaryTsconfigPath));
  } else if (options.workspace) {
    const workspaceRoot = findUp(start, isWorkspaceRoot);
    if (!workspaceRoot) {
      throw new Error(`No workspace root (pnpm-workspace.yaml or package.json#workspaces) found upward from ${inputPath}`);
    }
    root = fs.realpathSync(workspaceRoot);
  } else {
    const nearestConfig = findUp(start, (dir) => fs.existsSync(path.join(dir, "tsconfig.json")));
    if (nearestConfig) {
      root = fs.realpathSync(nearestConfig);
      primaryTsconfigPath = path.join(root, "tsconfig.json");
    } else {
      const workspaceRoot = findUp(start, isWorkspaceRoot);
      if (!workspaceRoot) {
        throw new Error(`No tsconfig.json found upward from ${inputPath}`);
      }
      root = fs.realpathSync(workspaceRoot);
    }
  }

  const config = loadConfig(root);
  const workspaceScope = resolveWorkspaceScope(options.workspaceScope, config);
  const configSet = new Set<string>();
  const seenReferences = new Set<string>();
  const addConfig = (configPath: string): void => {
    configSet.add(path.resolve(configPath));
  };
  const addReferences = (configPath: string): void => {
    for (const reference of configReferences(configPath, seenReferences)) {
      addConfig(reference);
    }
  };

  if (primaryTsconfigPath) addConfig(primaryTsconfigPath);

  if (primaryTsconfigPath) {
    addReferences(primaryTsconfigPath);
    if (!options.tsconfig && config.includeTestConfigs) {
      for (const sibling of discoverSiblingTestConfigs(primaryTsconfigPath)) {
        addConfig(sibling);
        addReferences(sibling);
      }
    }
  }

  for (const extraProject of config.projects) {
    const resolved = resolveReferencedTsconfig(path.resolve(root, extraProject));
    if (!resolved) continue;
    addConfig(resolved);
    addReferences(resolved);
  }

  if (!primaryTsconfigPath || options.workspace || isWorkspaceRoot(root)) {
    for (const discovered of discoverWorkspaceConfigs(root, config, workspaceScope)) {
      // Prefer leaf project configs. Solution roots are followed through references.
      addConfig(discovered);
      addReferences(discovered);
    }
  }

  const tsconfigPaths = [...configSet].sort();
  if (tsconfigPaths.length === 0) {
    throw new Error(`No usable tsconfig.json found under ${root}`);
  }
  const primary = primaryTsconfigPath ?? tsconfigPaths[0]!;
  const projectId = config.projectId ?? readPackageName(root) ?? path.basename(root);

  return {
    root,
    projectId,
    tsconfigPaths,
    primaryTsconfigPath: primary,
    workspace: Boolean(options.workspace) || isWorkspaceRoot(root),
    workspaceScope,
    config,
  };
}

/**
 * Groups a repo-relative file into a logical architecture module.
 */
export function deriveModuleName(relFile: string): string {
  const parts = relFile.split("/");
  if (parts[0] === "packages" || parts[0] === "apps") {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
  }
  const clean = parts[0] === "src" ? parts.slice(1) : parts;
  if (clean.length <= 1) return "root";
  if (["features", "modules", "pages", "app", "routes", "domains"].includes(clean[0]!) && clean.length >= 3) {
    return `${clean[0]}/${clean[1]}`;
  }
  return clean[0]!;
}

export function isExcluded(relFile: string, config: TsrayConfig): boolean {
  return matchesAny([...DEFAULT_EXCLUDES, ...config.exclude], relFile);
}

export function isEntrypointFile(relFile: string, config: TsrayConfig, packageEntrypoints: string[]): boolean {
  return matchesAny([...DEFAULT_ENTRYPOINTS, ...config.entrypoints, ...packageEntrypoints], relFile);
}

/**
 * Reads package.json#exports/main/module/bin and maps them to source files.
 * This keeps library entrypoints alive in dead-code analysis.
 */
export function readPackageEntrypoints(root: string): string[] {
  const pkg = readJsonFile<Record<string, unknown>>(path.join(root, "package.json"));
  if (!pkg) return [];

  const candidates = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      candidates.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) visit(item);
    }
  };

  visit(pkg.exports);
  visit(pkg.main);
  visit(pkg.module);
  visit(pkg.bin);

  const patterns = new Set<string>();
  const addCandidate = (relative: string): void => {
    if (!relative || relative.startsWith("..") || relative.includes("*")) return;
    const declarationStripped = relative.replace(/\.d\.(mts|cts|ts)$/, "");
    const withoutExtension = declarationStripped.replace(/\.(mjs|cjs|js|jsx|mts|cts|ts|tsx)$/, "");
    const extensionPattern = `${withoutExtension}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`;
    if (fs.existsSync(path.join(root, relative))) {
      patterns.add(toPosix(relative));
    }
    patterns.add(extensionPattern);
  };

  for (const candidate of candidates) {
    const clean = toPosix(candidate).replace(/^\.\//, "");
    if (!clean || clean.includes("*")) continue;
    addCandidate(clean);
    // Built packages publish dist/ or lib/; map those entrypoints back to src/
    // so library entrypoints stay alive in dead-code analysis.
    for (const prefix of ["dist/", "lib/", "build/"]) {
      if (clean.startsWith(prefix)) addCandidate(`src/${clean.slice(prefix.length)}`);
    }
  }
  return [...patterns];
}
