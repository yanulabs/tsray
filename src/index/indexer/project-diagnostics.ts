import path from "node:path";
import ts from "typescript";
import type { DiagnosticWarning } from "../types.js";
import { TEST_FILE_RE } from "../../util/glob.js";
import { toPosix } from "../../util/paths.js";
import type { DiagnosticCacheEntry, ParsedProject } from "./types.js";

export interface ProjectDiagnosticsContext {
  root: string;
  fileVersions: Map<string, number>;
  diagnosticsCache: Map<string, DiagnosticCacheEntry>;
}

/**
 * Collects per-file syntactic/semantic diagnostics (served from the
 * diagnostics cache unless `fullDiagnostics` is set) plus options/global
 * diagnostics, routing test-file entries to `warnings` and production
 * entries to `prodErrors`.
 */
export function collectProjectDiagnostics(
  context: ProjectDiagnosticsContext,
  project: ParsedProject,
  program: ts.Program,
  sourceFiles: readonly ts.SourceFile[],
  fullDiagnostics: boolean,
  warnings: DiagnosticWarning[],
  prodErrors: DiagnosticWarning[]
): void {
  const relOf = (sourceFile: ts.SourceFile): string =>
    toPosix(path.relative(context.root, sourceFile.fileName));
  const diagnosticsByFile = new Map<string, DiagnosticWarning[]>();
  const toWarning = (diagnostic: ts.Diagnostic, sourceFile: ts.SourceFile): DiagnosticWarning => {
    const relative = relOf(sourceFile);
    return {
      file: relative,
      line: sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      isTest: TEST_FILE_RE.test(relative),
    };
  };
  const recordFileDiagnostics = (sourceFile: ts.SourceFile, diagnostics: readonly ts.Diagnostic[]): void => {
    const absolute = path.resolve(sourceFile.fileName);
    const list = diagnosticsByFile.get(absolute) ?? [];
    for (const diagnostic of diagnostics) {
      if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
      if (project.references.length > 0 && [6305, 6307, 6310].includes(diagnostic.code)) continue;
      list.push(toWarning(diagnostic, sourceFile));
    }
    diagnosticsByFile.set(absolute, list);
  };

  for (const sourceFile of sourceFiles) {
    const absolute = path.resolve(sourceFile.fileName);
    const version = String(context.fileVersions.get(absolute) ?? 0);
    const cached = context.diagnosticsCache.get(absolute);
    if (!fullDiagnostics && cached?.version === version) {
      diagnosticsByFile.set(absolute, cached.diagnostics);
      continue;
    }
    const syntactic = program.getSyntacticDiagnostics(sourceFile);
    const semantic = program.getSemanticDiagnostics(sourceFile);
    recordFileDiagnostics(sourceFile, [...syntactic, ...semantic]);
    context.diagnosticsCache.set(absolute, {
      version,
      diagnostics: diagnosticsByFile.get(absolute) ?? [],
    });
  }

  for (const diagnostic of [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]) {
    if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
    // Project-reference build diagnostics are irrelevant to a language-service
    // index that never emits or requires prebuilt declaration outputs.
    if (project.references.length > 0 && [6305, 6310].includes(diagnostic.code)) continue;
    const file = diagnostic.file
      ? toPosix(path.relative(context.root, diagnostic.file.fileName))
      : toPosix(path.relative(context.root, project.path));
    prodErrors.push({
      file,
      line: diagnostic.file && diagnostic.start !== undefined
        ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1
        : 1,
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      isTest: false,
    });
  }

  for (const sourceFile of sourceFiles) {
    const entries = diagnosticsByFile.get(path.resolve(sourceFile.fileName)) ?? [];
    for (const entry of entries) {
      if (entry.isTest) warnings.push(entry);
      else prodErrors.push(entry);
    }
  }
}
