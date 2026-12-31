import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { sha256, stableStringify } from "./hasher.js";
import { matchesAny } from "../util/glob.js";
import { toPosix } from "../util/paths.js";

type DependencyFields = "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";

interface PackageManifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  exports?: unknown;
  main?: unknown;
  module?: unknown;
  bin?: unknown;
  types?: unknown;
  typings?: unknown;
  workspaces?: unknown;
}

interface ResolvedDependency {
  name: string;
  version: string;
  integrity?: string;
  resolved?: string;
  local?: boolean;
}

interface LockedPackage {
  version?: string;
  integrity?: string;
  resolved?: string;
  dependencies?: Record<string, unknown>;
  importer?: string;
  link?: boolean;
}

export interface LocalWorkspaceDependency {
  name: string;
  directory: string;
  manifestHash: string;
}

const DEPENDENCY_FIELDS: DependencyFields[] = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function dependencySpecs(manifest: PackageManifest): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (typeof version === "string") result[name] = version;
    }
  }
  return result;
}

function productionDependencySpecs(manifest: PackageManifest): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
    for (const [name, version] of Object.entries(manifest[field] ?? {})) {
      if (typeof version === "string") result[name] = version;
    }
  }
  return result;
}

function productionManifestPayload(manifest: PackageManifest): Record<string, unknown> {
  return {
    name: manifest.name,
    version: manifest.version,
    dependencies: manifest.dependencies ?? {},
    peerDependencies: manifest.peerDependencies ?? {},
    optionalDependencies: manifest.optionalDependencies ?? {},
    exports: manifest.exports,
    main: manifest.main,
    module: manifest.module,
    bin: manifest.bin,
    types: manifest.types ?? manifest.typings,
  };
}

function manifestPayload(manifest: PackageManifest): Record<string, unknown> {
  return {
    name: manifest.name,
    version: manifest.version,
    dependencies: manifest.dependencies ?? {},
    devDependencies: manifest.devDependencies ?? {},
    peerDependencies: manifest.peerDependencies ?? {},
    optionalDependencies: manifest.optionalDependencies ?? {},
    exports: manifest.exports,
    main: manifest.main,
    module: manifest.module,
    bin: manifest.bin,
    types: manifest.types ?? manifest.typings,
  };
}

function pnpmBaseVersion(version: string): string {
  return version.split("(")[0]!.replace(/^link:/, "");
}

interface YarnLockEntry {
  version?: string;
  integrity?: string;
  resolved?: string;
  dependencies?: Record<string, string>;
}

function unquoteYarnToken(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYarnV1Lockfile(content: string): Record<string, YarnLockEntry> {
  const entries: Record<string, YarnLockEntry> = {};
  let current: YarnLockEntry | null = null;
  let inDependencies = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!rawLine.startsWith(" ") && trimmed.endsWith(":")) {
      const header = trimmed.slice(0, -1).trim();
      current = {};
      inDependencies = false;
      entries[header] = current;
      continue;
    }

    if (!current) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent <= 2) {
      inDependencies = false;
      if (trimmed === "dependencies:" || trimmed === "optionalDependencies:") {
        inDependencies = true;
        current.dependencies ??= {};
        continue;
      }
      const match = /^([A-Za-z0-9_-]+)\s+(.+)$/.exec(trimmed);
      if (!match) continue;
      const [, field, rawValue] = match;
      const value = unquoteYarnToken(rawValue!);
      if (field === "version") current.version = value;
      else if (field === "integrity") current.integrity = value;
      else if (field === "resolved") current.resolved = value;
      continue;
    }

    if (inDependencies) {
      const depMatch = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+(.+)$/.exec(trimmed);
      if (!depMatch) continue;
      const depName = depMatch[1] ?? depMatch[2] ?? depMatch[3];
      const depVersion = unquoteYarnToken(depMatch[4]!);
      if (depName) {
        current.dependencies ??= {};
        current.dependencies[depName] = depVersion;
      }
    }
  }

  return entries;
}

function indexYarnEntries(
  raw: Record<string, unknown>
): { byDescriptor: Map<string, YarnLockEntry>; byName: Map<string, YarnLockEntry> } {
  const byDescriptor = new Map<string, YarnLockEntry>();
  const byName = new Map<string, YarnLockEntry>();

  for (const [header, value] of Object.entries(raw)) {
    if (header === "__metadata") continue;
    const record = asRecord(value);
    const depsRaw = asRecord(record.dependencies);
    const dependencies: Record<string, string> = {};
    for (const [depName, depVersion] of Object.entries(depsRaw)) {
      if (typeof depVersion === "string") dependencies[depName] = depVersion;
    }
    const entry: YarnLockEntry = {
      version: typeof record.version === "string" ? record.version : undefined,
      integrity:
        typeof record.integrity === "string"
          ? record.integrity
          : typeof record.checksum === "string"
            ? record.checksum
            : undefined,
      resolved:
        typeof record.resolved === "string"
          ? record.resolved
          : typeof record.resolution === "string"
            ? record.resolution
            : undefined,
      dependencies,
    };

    for (const part of header.split(",")) {
      const descriptor = unquoteYarnToken(part);
      if (!descriptor) continue;
      byDescriptor.set(descriptor, entry);
      const atIndex = descriptor.startsWith("@")
        ? descriptor.indexOf("@", 1)
        : descriptor.indexOf("@");
      if (atIndex > 0) {
        const pkgName = descriptor.slice(0, atIndex);
        const range = descriptor.slice(atIndex + 1).replace(/^npm:/, "");
        byDescriptor.set(`${pkgName}@${range}`, entry);
        if (!byName.has(pkgName)) byName.set(pkgName, entry);
      }
    }
  }

  return { byDescriptor, byName };
}

interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

interface PartialSemVer {
  major: number | null;
  minor: number | null;
  patch: number | null;
  prerelease: Array<string | number>;
}

function parsePrerelease(raw: string | undefined): Array<string | number> {
  if (!raw) return [];
  return raw
    .split(".")
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
}

function parseSemVer(raw: string): SemVer | null {
  const match =
    /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      raw.trim()
    );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
    prerelease: parsePrerelease(match[4]),
  };
}

function parsePartialSemVer(raw: string): PartialSemVer | null {
  const match =
    /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      raw.trim()
    );
  if (!match) return null;
  const part = (value: string | undefined): number | null => {
    if (value === undefined || value === "x" || value === "X" || value === "*") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    major: part(match[1]),
    minor: part(match[2]),
    patch: part(match[3]),
    prerelease: parsePrerelease(match[4]),
  };
}

function comparePrerelease(
  left: Array<string | number>,
  right: Array<string | number>
): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
    if (typeof a === "number") return -1;
    if (typeof b === "number") return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function compareCore(left: Pick<SemVer, "major" | "minor" | "patch">, right: Pick<SemVer, "major" | "minor" | "patch">): number {
  return (
    left.major - right.major ||
    left.minor - right.minor ||
    left.patch - right.patch
  );
}

function compareSemVer(left: SemVer, right: SemVer): number {
  const core = compareCore(left, right);
  return core !== 0 ? core : comparePrerelease(left.prerelease, right.prerelease);
}

function baseVersion(partial: PartialSemVer): SemVer {
  return {
    major: partial.major ?? 0,
    minor: partial.minor ?? 0,
    patch: partial.patch ?? 0,
    prerelease: partial.prerelease,
  };
}

function upperBoundFor(partial: PartialSemVer, operator: "^" | "~"): SemVer | null {
  if (partial.major === null) return null;
  if (operator === "~") {
    return partial.minor === null
      ? { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] };
  }
  if (partial.major > 0) {
    return { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] };
  }
  if (partial.minor === null) return { major: 1, minor: 0, patch: 0, prerelease: [] };
  if (partial.minor > 0) {
    return { major: 0, minor: partial.minor + 1, patch: 0, prerelease: [] };
  }
  if (partial.patch === null) return { major: 0, minor: 1, patch: 0, prerelease: [] };
  return { major: 0, minor: 0, patch: partial.patch + 1, prerelease: [] };
}

function matchesPartial(
  local: SemVer,
  operator: "^" | "~" | ">=" | ">" | "<=" | "<" | "=" | "",
  partial: PartialSemVer
): boolean {
  if (partial.major === null) {
    return operator === ">" || operator === "<" || operator === "<=" ? false : true;
  }
  if (operator === "^" || operator === "~") {
    const base = baseVersion(partial);
    const upper = upperBoundFor(partial, operator);
    return (
      compareSemVer(local, base) >= 0 &&
      (upper === null || compareCore(local, upper) < 0)
    );
  }
  const base = baseVersion(partial);
  if (operator === ">=") return compareSemVer(local, base) >= 0;
  if (operator === ">") return compareSemVer(local, base) > 0;
  if (operator === "<") return compareSemVer(local, base) < 0;
  if (operator === "<=") {
    if (partial.patch !== null || partial.prerelease.length > 0) {
      return compareSemVer(local, base) <= 0;
    }
    const upper =
      partial.minor === null
        ? { major: partial.major + 1, minor: 0, patch: 0, prerelease: [] }
        : { major: partial.major, minor: partial.minor + 1, patch: 0, prerelease: [] };
    return compareCore(local, upper) < 0;
  }
  if (operator === "=") {
    if (partial.minor === null) return local.major === partial.major;
    if (partial.patch === null) {
      return local.major === partial.major && local.minor === partial.minor;
    }
    return compareSemVer(local, base) === 0;
  }
  if (local.major !== partial.major) return false;
  if (partial.minor !== null && local.minor !== partial.minor) return false;
  if (partial.patch !== null && local.patch !== partial.patch) return false;
  if (partial.prerelease.length > 0) return compareSemVer(local, base) === 0;
  return local.prerelease.length === 0;
}

function matchesComparatorSet(local: SemVer, alternative: string): boolean {
  const trimmed = alternative.trim();
  if (!trimmed || trimmed === "*" || trimmed === "x" || trimmed === "X") return true;
  const hyphen = /^(.+?)\s+-\s+(.+)$/.exec(trimmed);
  if (hyphen) {
    const lower = parsePartialSemVer(hyphen[1]!);
    const upper = parsePartialSemVer(hyphen[2]!);
    if (!lower || !upper || lower.major === null || upper.major === null) return false;
    const upperBase = baseVersion(upper);
    const upperInclusive =
      upper.minor === null || upper.patch === null
        ? compareCore(local, upperBase) <= 0
        : compareSemVer(local, upperBase) <= 0;
    return compareSemVer(local, baseVersion(lower)) >= 0 && upperInclusive;
  }
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const parsed: Array<{ operator: "^" | "~" | ">=" | ">" | "<=" | "<" | "=" | ""; partial: PartialSemVer }> = [];
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
    if (!match) return false;
    const partial = parsePartialSemVer(match[2]!);
    if (!partial) return false;
    parsed.push({
      operator: (match[1] ?? "") as "^" | "~" | ">=" | ">" | "<=" | "<" | "=" | "",
      partial,
    });
  }
  if (local.prerelease.length > 0) {
    const allowed = parsed.some(
      ({ partial }) =>
        partial.prerelease.length > 0 &&
        partial.major === local.major &&
        partial.minor === local.minor &&
        partial.patch === local.patch
    );
    if (!allowed) return false;
  }
  return parsed.every(({ operator, partial }) =>
    matchesPartial(local, operator, partial)
  );
}

function semverSatisfies(local: SemVer, specifier: string): boolean {
  return specifier
    .split("||")
    .map((part) => part.trim())
    .filter(Boolean)
    .some((alternative) => matchesComparatorSet(local, alternative));
}

export class WorkspaceDependencyIndex {
  private readonly manifests = new Map<string, { directory: string; manifest: PackageManifest; hash: string }>();
  private readonly packagesByName = new Map<string, string>();
  private readonly lock: { kind: "pnpm" | "npm" | "yarn"; data: Record<string, unknown> } | null;
  private readonly yarnIndex: {
    byDescriptor: Map<string, YarnLockEntry>;
    byName: Map<string, YarnLockEntry>;
  } | null = null;
  private readonly fingerprintCache = new Map<string, string>();
  private readonly revisionCache = new Map<string, string | null>();

  constructor(private readonly root: string, projectPaths: string[]) {
    const directories = new Set<string>([root, ...projectPaths.map((file) => path.dirname(file))]);
    const pnpmFile = path.join(root, "pnpm-lock.yaml");
    const npmFile = path.join(root, "package-lock.json");
    const yarnFile = path.join(root, "yarn.lock");
    if (fs.existsSync(pnpmFile)) {
      try {
        this.lock = { kind: "pnpm", data: asRecord(parseYaml(fs.readFileSync(pnpmFile, "utf8"))) };
      } catch {
        this.lock = null;
      }
    } else if (fs.existsSync(npmFile)) {
      const data = readJson<Record<string, unknown>>(npmFile);
      this.lock = data ? { kind: "npm", data } : null;
    } else if (fs.existsSync(yarnFile)) {
      const rawText = fs.readFileSync(yarnFile, "utf8");
      let parsed: Record<string, unknown> | null;
      if (/^#\s*yarn lockfile v1\b/m.test(rawText)) {
        parsed = parseYarnV1Lockfile(rawText);
      } else {
        try {
          parsed = asRecord(parseYaml(rawText));
        } catch {
          parsed = parseYarnV1Lockfile(rawText);
        }
      }
      if (parsed && Object.keys(parsed).length > 0) {
        this.lock = { kind: "yarn", data: parsed };
        this.yarnIndex = indexYarnEntries(parsed);
      } else {
        this.lock = null;
      }
    } else {
      this.lock = null;
    }

    if (this.lock?.kind === "pnpm") {
      for (const importer of Object.keys(asRecord(this.lock.data.importers))) {
        if (importer !== ".") directories.add(path.resolve(root, importer));
      }
    }
    if (this.lock?.kind === "npm") {
      for (const key of Object.keys(asRecord(this.lock.data.packages))) {
        if (!key || key.includes("node_modules/")) continue;
        const manifest = readJson<PackageManifest>(path.join(root, key, "package.json"));
        if (manifest?.name) directories.add(path.join(root, key));
      }
    }
    for (const directory of this.discoverWorkspaceDirectories()) {
      directories.add(directory);
    }

    for (const directory of directories) {
      this.loadManifest(directory);
    }
  }

  private workspacePatterns(): string[] | null {
    const pnpmWorkspace = path.join(this.root, "pnpm-workspace.yaml");
    if (fs.existsSync(pnpmWorkspace)) {
      try {
        const parsed = asRecord(parseYaml(fs.readFileSync(pnpmWorkspace, "utf8")));
        if (Array.isArray(parsed.packages)) {
          const patterns = parsed.packages
            .filter((entry): entry is string => typeof entry === "string")
            .map((entry) => entry.trim())
            .filter(Boolean);
          if (patterns.length > 0) return patterns;
        }
      } catch {
        // Fall through to package.json#workspaces.
      }
    }
    const rootManifest = readJson<PackageManifest>(path.join(this.root, "package.json"));
    const workspaces = rootManifest?.workspaces;
    if (Array.isArray(workspaces)) {
      const patterns = workspaces.filter((entry): entry is string => typeof entry === "string");
      if (patterns.length > 0) return patterns;
    } else if (workspaces && typeof workspaces === "object") {
      const packages = (workspaces as { packages?: unknown }).packages;
      if (Array.isArray(packages)) {
        const patterns = packages.filter((entry): entry is string => typeof entry === "string");
        if (patterns.length > 0) return patterns;
      }
    }
    return null;
  }

  private discoverWorkspaceDirectories(): string[] {
    const patterns = this.workspacePatterns();
    if (!patterns || patterns.length === 0) return [];
    const positive: string[] = [];
    const negative: string[] = [];
    for (const raw of patterns) {
      const negated = raw.startsWith("!");
      const pattern = (negated ? raw.slice(1) : raw)
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/\/+$/, "");
      if (!pattern || pattern === ".") continue;
      (negated ? negative : positive).push(pattern);
    }
    if (positive.length === 0) return [];
    const includes = positive.map((pattern) =>
      pattern.endsWith("package.json") ? pattern : `${pattern}/package.json`
    );
    if (includes.length === 0) return [];
    const files = ts.sys.readDirectory(
      this.root,
      [".json"],
      ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/out/**", "**/coverage/**"],
      includes,
      10
    );
    const directories = new Set<string>();
    for (const file of files) {
      if (path.basename(file) !== "package.json") continue;
      const directory = path.resolve(path.dirname(file));
      const relative = toPosix(path.relative(this.root, directory));
      if (relative.startsWith("..")) continue;
      if (positive.length > 0 && !matchesAny(positive, relative)) continue;
      if (negative.length > 0 && matchesAny(negative, relative)) continue;
      directories.add(directory);
    }
    return [...directories];
  }

  private loadManifest(
    directory: string
  ): { directory: string; manifest: PackageManifest; hash: string } | null {
    const resolvedDir = path.resolve(directory);
    const existing = this.manifests.get(resolvedDir);
    if (existing) return existing;
    const manifest = readJson<PackageManifest>(path.join(resolvedDir, "package.json"));
    if (!manifest) return null;
    const hash = sha256(stableStringify(manifestPayload(manifest)));
    const entry = { directory: resolvedDir, manifest, hash };
    this.manifests.set(resolvedDir, entry);
    if (manifest.name) this.packagesByName.set(manifest.name, resolvedDir);
    return entry;
  }

  localDependencies(projectPath: string): LocalWorkspaceDependency[] {
    const project = this.manifests.get(path.dirname(projectPath)) ?? this.loadManifest(path.dirname(projectPath));
    if (!project) return [];
    const locals: LocalWorkspaceDependency[] = [];
    const importer = this.importerKey(path.dirname(projectPath));
    for (const [name, specifier] of Object.entries(dependencySpecs(project.manifest))) {
      const directory = this.resolveLocalDirectory(name, specifier, importer);
      if (!directory) continue;
      const dependency = this.manifests.get(directory) ?? this.loadManifest(directory);
      if (!dependency) continue;
      locals.push({ name, directory: dependency.directory, manifestHash: dependency.hash });
    }
    return locals.sort((a, b) => a.name.localeCompare(b.name));
  }

  projectRevision(projectPath: string): string | null {
    let directory = path.dirname(projectPath);
    while (directory !== this.root && directory.startsWith(this.root)) {
      if (this.revisionCache.has(directory)) return this.revisionCache.get(directory) ?? null;
      const gitPath = path.join(directory, ".git");
      if (fs.existsSync(gitPath) && fs.statSync(gitPath).isFile()) {
        try {
          const revision = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          }).trim();
          this.revisionCache.set(directory, revision);
          return revision;
        } catch {
          this.revisionCache.set(directory, null);
          return null;
        }
      }
      directory = path.dirname(directory);
    }
    return null;
  }

  fingerprint(projectPath: string): string {
    const cached = this.fingerprintCache.get(projectPath);
    if (cached) return cached;
    const project = this.manifests.get(path.dirname(projectPath));
    const direct = project ? dependencySpecs(project.manifest) : {};
    const resolved: ResolvedDependency[] = [];
    const visited = new Set<string>();
    const visit = (name: string, specifier: string, importer: string, versionHint?: string): void => {
      const key = `${name}@${specifier}@${versionHint ?? ""}@${importer}`;
      if (visited.has(key)) return;
      visited.add(key);
      const localDirectory = this.resolveLocalDirectory(name, specifier, importer);
      if (localDirectory) {
        const local = this.manifests.get(localDirectory) ?? this.loadManifest(localDirectory);
        if (local) {
          const localHash = sha256(stableStringify(productionManifestPayload(local.manifest)));
          resolved.push({ name, version: specifier, integrity: localHash, local: true });
          this.visitManifest(local.manifest, local.directory, visit, visited);
        } else {
          resolved.push({ name, version: specifier, local: true });
        }
        return;
      }
      const entry = this.resolveExternal(name, importer, versionHint ?? specifier);
      resolved.push({ name, version: entry?.version ?? versionHint ?? specifier, integrity: entry?.integrity, resolved: entry?.resolved });
      for (const [child, childVersion] of Object.entries(entry?.dependencies ?? {})) {
        visit(child, String(childVersion), entry?.importer ?? importer, String(childVersion));
      }
    };
    if (project) {
      const importer = this.importerKey(path.dirname(projectPath));
      for (const [name, specifier] of Object.entries(direct)) {
        const locked = this.lockedDirect(name, importer, specifier);
        visit(name, specifier, importer, locked?.version);
      }
    }
    resolved.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)));
    const fingerprint = sha256(stableStringify({
      project: project?.hash ?? "",
      dependencies: resolved,
    }));
    this.fingerprintCache.set(projectPath, fingerprint);
    return fingerprint;
  }

  private visitManifest(
    manifest: PackageManifest,
    directory: string,
    visit: (name: string, specifier: string, importer: string, versionHint?: string) => void,
    visited: Set<string>
  ): void {
    const importer = this.importerKey(directory);
    for (const [name, specifier] of Object.entries(productionDependencySpecs(manifest))) {
      const key = `local:${importer}:${name}:${specifier}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const locked = this.lockedDirect(name, importer, specifier);
      visit(name, specifier, importer, locked?.version);
    }
  }

  private resolveLocalDirectory(name: string, specifier: string, importer: string): string | null {
    const importerDirectory = importer === "." ? this.root : path.resolve(this.root, importer);
    const explicit = (raw: string | undefined): string | null => {
      if (!raw) return null;
      if (raw.startsWith("link:")) return path.resolve(importerDirectory, raw.slice("link:".length));
      if (raw.startsWith("file:")) return path.resolve(importerDirectory, raw.slice("file:".length));
      return null;
    };
    const fromSpecifier = explicit(specifier);
    if (fromSpecifier) return fromSpecifier;
    if (specifier.startsWith("workspace:")) {
      const named = this.packagesByName.get(name);
      if (named) return named;
    }
    const locked = this.lockedDirect(name, importer, specifier);
    const fromLocked = explicit(locked?.version) ?? explicit(locked?.resolved);
    if (fromLocked) return fromLocked;
    if (locked?.link && locked.resolved) {
      const resolved = locked.resolved.replace(/^file:/, "");
      return path.isAbsolute(resolved) ? path.resolve(resolved) : path.resolve(this.root, resolved);
    }
    const named = this.packagesByName.get(name);
    if (named && this.specifierMatchesLocal(named, specifier)) return named;
    return null;
  }

  private specifierMatchesLocal(directory: string, specifier: string): boolean {
    const local = this.manifests.get(directory) ?? this.loadManifest(directory);
    if (!local) return false;
    const raw = specifier.trim();
    if (!raw || raw === "*" || raw.toLowerCase() === "latest") return true;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false;
    const localVersion = local.manifest.version?.replace(/^v/, "");
    if (!localVersion) return false;
    const parsedLocal = parseSemVer(localVersion);
    if (!parsedLocal) return false;
    return semverSatisfies(parsedLocal, raw);
  }

  private importerKey(directory: string): string {
    const relative = toPosix(path.relative(this.root, directory));
    return relative || ".";
  }

  private lockedDirect(name: string, importer: string, specifier?: string): LockedPackage | null {
    if (this.lock?.kind === "pnpm") {
      const importerRecord = asRecord(asRecord(this.lock.data.importers)[importer]);
      let entry: Record<string, unknown> = {};
      for (const field of DEPENDENCY_FIELDS) {
        const candidate = asRecord(importerRecord[field])[name];
        if (candidate) {
          entry = asRecord(candidate);
          break;
        }
      }
      const version = typeof entry.version === "string" ? entry.version : undefined;
      const resolved = this.pnpmPackage(name, version);
      return { version, integrity: resolved?.integrity, resolved: resolved?.resolved, dependencies: resolved?.dependencies, importer };
    }
    if (this.lock?.kind === "npm") {
      const resolved = this.npmPackage(name, importer);
      return { version: resolved?.version, integrity: resolved?.integrity, resolved: resolved?.resolved, dependencies: resolved?.dependencies, importer: resolved?.importer, link: resolved?.link };
    }
    if (this.lock?.kind === "yarn") {
      return this.yarnPackage(name, importer, specifier);
    }
    return null;
  }

  private resolveExternal(name: string, importer: string, versionHint?: string): LockedPackage | null {
    if (this.lock?.kind === "pnpm") return this.pnpmPackage(name, versionHint);
    if (this.lock?.kind === "npm") return this.npmPackage(name, importer);
    if (this.lock?.kind === "yarn") return this.yarnPackage(name, importer, versionHint);
    return null;
  }

  private yarnPackage(
    name: string,
    importer: string,
    specifier?: string
  ): LockedPackage | null {
    if (!this.yarnIndex) return null;
    const normalizedSpec = specifier?.replace(/^npm:/, "");
    const entry =
      (specifier ? this.yarnIndex.byDescriptor.get(`${name}@${specifier}`) : undefined) ??
      (normalizedSpec ? this.yarnIndex.byDescriptor.get(`${name}@${normalizedSpec}`) : undefined) ??
      this.yarnIndex.byName.get(name);
    if (!entry) return null;
    return {
      version: entry.version,
      integrity: entry.integrity,
      resolved: entry.resolved,
      dependencies: entry.dependencies,
      importer,
    };
  }

  private pnpmPackage(name: string, version?: string): { integrity?: string; resolved?: string; dependencies?: Record<string, unknown> } | null {
    if (!this.lock || this.lock.kind !== "pnpm" || !version) return null;
    const packages = asRecord(this.lock.data.packages);
    const snapshots = asRecord(this.lock.data.snapshots);
    const base = pnpmBaseVersion(version);
    const find = (record: Record<string, unknown>): Record<string, unknown> | null => {
      const exact = record[`${name}@${version}`] ?? record[`${name}@${base}`];
      if (exact) return asRecord(exact);
      const prefix = `${name}@${base}`;
      const key = Object.keys(record).find((candidate) => candidate === prefix || candidate.startsWith(`${prefix}(`));
      return key ? asRecord(record[key]) : null;
    };
    const packageEntry = find(packages);
    const snapshot = find(snapshots);
    const resolution = asRecord(packageEntry?.resolution);
    return {
      integrity: typeof resolution.integrity === "string" ? resolution.integrity : undefined,
      resolved: typeof resolution.resolved === "string" ? resolution.resolved : undefined,
      dependencies: asRecord(snapshot?.dependencies),
    };
  }

  private npmPackage(name: string, importer: string): LockedPackage | null {
    if (!this.lock || this.lock.kind !== "npm") return null;
    const packages = asRecord(this.lock.data.packages);
    const directory = importer === "." ? this.root : path.resolve(this.root, importer);
    const candidates: string[] = [];
    let current = directory;
    while (current.startsWith(this.root)) {
      candidates.push(toPosix(path.relative(this.root, path.join(current, "node_modules", name))));
      if (current === this.root) break;
      current = path.dirname(current);
    }
    for (const candidate of candidates) {
      const entry = asRecord(packages[candidate]);
      if (Object.keys(entry).length === 0) continue;
      return {
        version: typeof entry.version === "string" ? entry.version : undefined,
        integrity: typeof entry.integrity === "string" ? entry.integrity : undefined,
        resolved: typeof entry.resolved === "string" ? entry.resolved : undefined,
        dependencies: asRecord(entry.dependencies),
        importer: candidate.includes("/node_modules/") ? candidate.slice(0, candidate.lastIndexOf("/node_modules/")) : ".",
        link: entry.link === true,
      };
    }
    return null;
  }
}
