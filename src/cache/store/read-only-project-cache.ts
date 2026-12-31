import fs from "node:fs";
import { DatabaseSync } from "./sqlite.js";
import { readProjectCacheRows } from "./project-cache-rows.js";
import type { ProjectCacheEntry, ProjectCacheProvider } from "../../index/types.js";

export class ReadOnlyProjectCacheStore implements ProjectCacheProvider {
  private readonly database: DatabaseSync | null;

  constructor(file: string) {
    try {
      this.database = fs.existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : null;
      this.database?.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      this.database = null;
    }
  }

  readProjects(projectPaths: string[]): Map<string, ProjectCacheEntry> {
    if (!this.database) return new Map();
    try {
      return readProjectCacheRows(this.database, projectPaths);
    } catch {
      return new Map();
    }
  }

  writeProjects(_entries: ProjectCacheEntry[]): void {
    // Diff seeding is deliberately read-only.
  }

  close(): void {
    this.database?.close();
  }
}
