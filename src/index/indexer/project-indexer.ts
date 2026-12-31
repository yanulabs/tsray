import path from "node:path";
import type ts from "typescript";
import type { resolveProject } from "../../util/paths.js";
import { toPosix } from "../../util/paths.js";
import { TEST_FILE_RE } from "../../util/glob.js";
import { collectProjectDiagnostics } from "./project-diagnostics.js";
import { SymbolRegistrar } from "./project-symbols.js";
import { addImportAndWrapperEdges } from "./project-edges.js";
import { addStructuralImplementationEdges } from "./project-structural.js";
import {
  addProjectFileRecords,
  collectOwnedSourceFiles,
} from "./project-file-records.js";
import {
  indexSourceFileSymbols,
  type SymbolExtractionContext,
} from "./project-symbol-declarations.js";
import { resolveSymbolTargetByIdentity } from "./symbol-utils.js";
import type {
  DiagnosticCacheEntry,
  IndexAccumulator,
  ParsedProject,
} from "./types.js";

export interface ProjectIndexContext {
  root: string;
  config: ReturnType<typeof resolveProject>["config"];
  packageEntrypoints: string[];
  fileVersions: Map<string, number>;
  diagnosticsCache: Map<string, DiagnosticCacheEntry>;
}

export function indexProject(
  context: ProjectIndexContext,
  project: ParsedProject,
  program: ts.Program,
  checker: ts.TypeChecker,
  accumulator: IndexAccumulator,
  fullDiagnostics: boolean
): void {
  const {
    symbols,
    edges,
    fileImports,
    files,
    warnings,
    prodErrors,
    modules: moduleSet,
    declarationIds,
    pendingWraps,
    seenFileImports,
    seenEdges,
    symbolBody,
  } = accumulator;
  const sourceFiles = collectOwnedSourceFiles(program, project.ownedFiles);
  const declToId = new Map<ts.Node, string>();

  const relOf = (sourceFile: ts.SourceFile): string =>
    toPosix(path.relative(context.root, sourceFile.fileName));
  const isTestFile = (sourceFile: ts.SourceFile): boolean =>
    TEST_FILE_RE.test(relOf(sourceFile));
  const resolveSymbolTarget = (
    symbol: ts.Symbol,
    _checker: ts.TypeChecker,
    _declToId: Map<ts.Node, string>,
    preferAccessor?: "get" | "set"
  ): string | null =>
    resolveSymbolTargetByIdentity(
      symbol,
      checker,
      declToId,
      declarationIds,
      context.root,
      preferAccessor
    );
  const resolveDeclarationTarget = (
    targetChecker: ts.TypeChecker,
    node: ts.Node,
    _declToId: Map<ts.Node, string>,
    preferAccessor?: "get" | "set"
  ): string | null => {
    const symbol = targetChecker.getSymbolAtLocation(node);
    return symbol
      ? resolveSymbolTarget(symbol, targetChecker, _declToId, preferAccessor)
      : null;
  };

  addProjectFileRecords(sourceFiles, relOf, {
    config: context.config,
    packageEntrypoints: context.packageEntrypoints,
    files,
    modules: moduleSet,
  });

  const projectFileSet = new Set(
    sourceFiles.map((sourceFile) => path.resolve(sourceFile.fileName))
  );
  collectProjectDiagnostics(
    context,
    project,
    program,
    sourceFiles,
    fullDiagnostics,
    warnings,
    prodErrors
  );
  const fileId = (relative: string): string => `file:${relative}`;
  const registrar = new SymbolRegistrar({
    root: context.root,
    config: context.config,
    packageEntrypoints: context.packageEntrypoints,
    symbols,
    files,
    declarationIds,
    symbolBody,
    declToId,
    relOf,
    isTestFile,
  });

  const symbolContext: SymbolExtractionContext = {
    checker,
    registrar,
    declToId,
    files,
    symbols,
    pendingWraps,
    resolveDeclarationTarget,
    resolveSymbolTarget,
  };
  for (const sourceFile of sourceFiles) {
    const relative = relOf(sourceFile);
    indexSourceFileSymbols(sourceFile, relative, symbolContext);
  }

  const { addEdge } = addImportAndWrapperEdges({
    root: context.root,
    config: context.config,
    project,
    program,
    checker,
    sourceFiles,
    files,
    fileImports,
    symbols,
    edges,
    seenEdges,
    seenFileImports,
    pendingWraps,
    declToId,
    relOf,
    fileId,
    resolveSymbolTarget,
  });

  addStructuralImplementationEdges({
    checker,
    declToId,
    projectFileSet,
    symbols,
    addEdge,
  });
}
