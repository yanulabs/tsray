import type { DatabaseSync } from "node:sqlite";
import type { ProjectCacheEntry } from "../../index/types.js";
import { PROJECT_CACHE_VERSION } from "../../index/types.js";

interface ProjectCacheRow {
  project_path: string;
  input_hash: string;
  project_sig_hash: string;
  payload_json: string;
}

function isProjectCacheEntry(value: unknown, row: ProjectCacheRow): value is ProjectCacheEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    entry.cacheVersion === PROJECT_CACHE_VERSION &&
    entry.projectPath === row.project_path &&
    entry.inputHash === row.input_hash &&
    entry.projectSigHash === row.project_sig_hash &&
    typeof entry.outputHash === "string" &&
    Array.isArray(entry.symbols) &&
    Array.isArray(entry.edges) &&
    Array.isArray(entry.fileImports) &&
    Array.isArray(entry.files) &&
    Array.isArray(entry.warnings) &&
    Array.isArray(entry.prodErrors) &&
    Array.isArray(entry.modules)
  );
}

export function readProjectCacheRows(
  db: DatabaseSync,
  projectPaths: string[]
): Map<string, ProjectCacheEntry> {
  const result = new Map<string, ProjectCacheEntry>();
  const statement = db.prepare(
    "SELECT project_path, input_hash, project_sig_hash, payload_json FROM project_cache WHERE project_path = ?"
  );
  for (const projectPath of projectPaths) {
    const row = statement.get(projectPath) as ProjectCacheRow | undefined;
    if (!row) continue;
    try {
      const entry = JSON.parse(row.payload_json) as unknown;
      if (!isProjectCacheEntry(entry, row)) continue;
      result.set(projectPath, entry);
    } catch {
      // Corrupt or old cache rows are treated as misses.
    }
  }
  return result;
}
