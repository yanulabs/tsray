import fs from "node:fs";
import path from "node:path";
import { analyzeCss } from "./analyzer.js";
import { validateGlobalClasses } from "./global-classes.js";
import type { CssAnalysis, CssAnalysisProject, CssDiagnostic } from "./types.js";

/** Narrow contract needed by CSS analysis; keeps the service testable. */
export interface CssAnalysisSource {
  readonly root: string;
  readonly analysisRevision: number;
  getAnalysisProjects(): CssAnalysisProject[];
}

export interface CssAnalysisRequest {
  extraCssFiles?: readonly string[];
  includeGenerated?: boolean;
  auditGlobalClasses?: boolean;
}

interface CachedAnalysisEntry {
  key: string;
  analysis: CssAnalysis;
  fileSignatures: Map<string, string>;
  audited: CssAnalysis | null;
}

function statSignature(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function compareDiagnostics(a: CssDiagnostic, b: CssDiagnostic): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.code.localeCompare(b.code) ||
    a.symbol.localeCompare(b.symbol)
  );
}

/**
 * Per-server cache for the optional CSS model. The indexer revision changes on
 * every rebuild and on every watched file event, so edited CSS invalidates the
 * cache even when the TypeScript graph digest is unchanged. Ignored directories
 * and explicit `extra_css_files` are not reliably watched, so cache hits also
 * verify the mtime/size signature of every analyzed/requested CSS file.
 */
export class CssAnalysisService {
  private cached: CachedAnalysisEntry | null = null;

  constructor(private readonly source: CssAnalysisSource) {}

  analyze(request: CssAnalysisRequest = {}): CssAnalysis {
    // Caller order determines cascade source order and must be preserved.
    const extras = [...(request.extraCssFiles ?? [])];
    const includeGenerated = request.includeGenerated ?? false;
    const auditGlobalClasses = request.auditGlobalClasses ?? false;
    const key = [
      this.source.analysisRevision,
      includeGenerated ? "generated" : "source",
      extras.join("\u0000"),
    ].join("|");

    if (!this.cached || this.cached.key !== key || !this.isFresh(this.cached)) {
      const analysis = analyzeCss({
        root: this.source.root,
        projects: this.source.getAnalysisProjects(),
        extraCssFiles: extras,
        includeGenerated,
        auditGlobalClasses: false,
      });
      const tracked = new Set<string>();
      const track = (file: string): void => {
        tracked.add(
          path.isAbsolute(file)
            ? path.resolve(file)
            : path.resolve(this.source.root, file)
        );
      };
      for (const extra of extras) track(extra);
      for (const file of analysis.files) track(file);
      // Skipped files (parse failures, missing extras) are not watched, so
      // track them too: fixing or creating one must invalidate the cache.
      for (const skipped of analysis.skippedFiles) track(skipped.file);
      const fileSignatures = new Map<string, string>();
      for (const file of tracked) {
        fileSignatures.set(file, statSignature(file));
      }
      this.cached = { key, analysis, fileSignatures, audited: null };
    }

    if (!auditGlobalClasses) return this.cached.analysis;
    if (!this.cached.audited) {
      const base = this.cached.analysis;
      const diagnostics = [
        ...base.diagnostics,
        ...validateGlobalClasses({ rules: base.rules, bindings: base.bindings }),
      ].sort(compareDiagnostics);
      this.cached.audited = { ...base, diagnostics };
    }
    return this.cached.audited;
  }

  private isFresh(entry: CachedAnalysisEntry): boolean {
    for (const [file, signature] of entry.fileSignatures) {
      if (statSignature(file) !== signature) return false;
    }
    return true;
  }
}
