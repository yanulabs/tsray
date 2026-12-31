import path from "node:path";
import { toPosix } from "../util/paths.js";

export function relativePosix(root: string, file: string): string {
  return toPosix(path.relative(root, file));
}

/** Normalize an absolute or repo-relative path to a repo-relative POSIX path. */
export function normalizeCssFilePath(file: string, root?: string): string {
  const normalized = file.replace(/\\/g, "/");
  const absolute =
    path.isAbsolute(file) || /^[A-Za-z]:\//.test(normalized);
  const relative =
    root && absolute ? relativePosix(root, file) : normalized;
  return relative.replace(/^\.\//, "");
}

/** Resolve a binding target (repo-relative or absolute) to an absolute path. */
export function resolveCssFilePath(file: string, root: string): string {
  const normalized = file.replace(/\\/g, "/");
  if (path.isAbsolute(file) || /^[A-Za-z]:\//.test(normalized)) {
    return path.resolve(file);
  }
  return path.resolve(root, file);
}
