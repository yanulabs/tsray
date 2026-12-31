import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const GB = 1024 ** 3;
const CGROUP_V2_ROOT = "/sys/fs/cgroup";

function readNumber(file: string): number | null {
  try {
    const value = fs.readFileSync(file, "utf8").trim();
    if (value === "max" || value.length === 0) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

function processCgroupV2Path(): string | null {
  try {
    const line = fs
      .readFileSync("/proc/self/cgroup", "utf8")
      .split(/\r?\n/)
      .find((entry) => entry.startsWith("0::"));
    return line?.slice(3).trim() || null;
  } catch {
    return null;
  }
}

export function normalizeCgroupV2Path(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = path.posix.normalize(trimmed);
  if (!normalized.startsWith("/")) return null;
  if (normalized.split("/").includes("..")) return null;
  const withoutTrailingSlash = normalized.replace(/\/+$/, "");
  return withoutTrailingSlash || null;
}

/**
 * Cgroup v2 directories from the leaf path up through intermediate parent
 * slices (e.g. Kubernetes pod slices) to the mount root.
 */
export function cgroupV2Directories(
  subgroup: string | null,
  root: string = CGROUP_V2_ROOT
): string[] {
  const normalizedRoot = path.resolve(root);
  const directories: string[] = [];
  const seen = new Set<string>();
  const add = (directory: string): void => {
    const resolved = path.resolve(directory);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    directories.push(resolved);
  };
  const normalized = normalizeCgroupV2Path(subgroup);
  if (normalized) {
    const segments = normalized.split("/").filter(Boolean);
    for (let length = segments.length; length >= 1; length--) {
      add(path.join(normalizedRoot, ...segments.slice(0, length)));
    }
  }
  add(normalizedRoot);
  return directories;
}

export function parseCgroupV2AvailableMemory(
  subgroup: string | null,
  root: string = CGROUP_V2_ROOT
): number | null {
  let available: number | null = null;
  for (const directory of cgroupV2Directories(subgroup, root)) {
    const limit = readNumber(path.join(directory, "memory.max"));
    if (limit === null) continue;
    const current = readNumber(path.join(directory, "memory.current")) ?? 0;
    const candidate = Math.max(0, limit - current);
    available = available === null ? candidate : Math.min(available, candidate);
  }
  return available;
}

function linuxAvailableMemory(): number | null {
  const subgroup = processCgroupV2Path();
  const v2 = parseCgroupV2AvailableMemory(subgroup);
  if (v2 !== null) return v2;

  const v1Limit = readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  if (v1Limit !== null && v1Limit < os.totalmem()) {
    const current = readNumber("/sys/fs/cgroup/memory/memory.usage_in_bytes") ?? 0;
    return Math.max(0, v1Limit - current);
  }
  return null;
}

function macosAvailableMemory(): number | null {
  try {
    const output = execFileSync("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: 1000 });
    const pageSize = Number(output.match(/page size of (\d+) bytes/)?.[1] ?? 4096);
    const pages = (label: string): number => Number(output.match(new RegExp(`${label}:\\s+(\\d+)`))?.[1] ?? 0);
    return (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * pageSize;
  } catch {
    return null;
  }
}

export function combineAvailableMemory(
  totalBytes: number,
  options: {
    platform?: NodeJS.Platform;
    containerBytes?: number | null;
    reclaimableBytes?: number | null;
    freeBytes?: number;
  } = {}
): number {
  const platform = options.platform ?? process.platform;
  const hasContainer = options.containerBytes !== null && options.containerBytes !== undefined;
  const free = hasContainer
    ? Math.min(Math.max(0, options.containerBytes ?? 0), totalBytes)
    : options.reclaimableBytes ??
      Math.max(options.freeBytes ?? 0, totalBytes * 0.2);
  const ratio = platform === "darwin" || platform === "win32" ? 0.15 : 0.05;
  const headroom = (hasContainer ? free : totalBytes) * ratio;
  return Math.max(0, free - headroom);
}

/** Memory currently available to tsray, including Linux container limits. */
export function availableMemoryBytes(): number {
  const total = os.totalmem();
  const container = process.platform === "linux" ? linuxAvailableMemory() : null;
  const reclaimable =
    container === null && process.platform === "darwin" ? macosAvailableMemory() : null;
  return combineAvailableMemory(total, {
    platform: process.platform,
    containerBytes: container,
    reclaimableBytes: reclaimable,
    freeBytes: os.freemem(),
  });
}

/**
 * Pure worker-count calculation kept separate for deterministic tests.
 *
 * Workers now reuse parsed default lib source files, stream results per
 * project, and drop per-project snapshots after serialization; measured cold
 * indexing peaks around 0.5 GB per worker on a 1,240-file monorepo (down from
 * ~0.77 GB). A 1 GB budget leaves margin for larger projects while fitting
 * more workers on 8 GB machines.
 */
export function calculateWorkerCount(
  availableBytes: number,
  projectCount: number,
  override?: number
): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.max(1, Math.min(projectCount, Math.floor(override)));
  }
  const headroom = 1.5 * GB;
  const memoryWorkers = Math.floor((Math.max(0, availableBytes) - headroom) / GB);
  return Math.max(1, Math.min(projectCount, 8, memoryWorkers));
}

export function defaultWorkerCount(projectCount: number, override?: number): number {
  return calculateWorkerCount(availableMemoryBytes(), projectCount, override);
}
