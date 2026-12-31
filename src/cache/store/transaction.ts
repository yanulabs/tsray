import type { DatabaseSync } from "node:sqlite";

/**
 * Runs `fn` inside an immediate write transaction, committing on success and
 * rolling back on failure. Rollback errors are ignored because SQLite may
 * already have closed the transaction.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction may already be closed by SQLite.
    }
    throw error;
  }
}
