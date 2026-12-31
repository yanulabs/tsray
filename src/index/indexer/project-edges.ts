import type ts from "typescript";
import type { resolveProject } from "../../util/paths.js";
import type {
  EdgeKind,
  EdgeRecord,
  FileImportEdge,
  FileRecord,
  SymbolRecord,
} from "../types.js";
import {
  createEdgeCollector,
  createFileImportCollector,
  createSymbolTargetResolver,
} from "./project-edge-collector.js";
import {
  addModuleStatementEdges,
  addSourceFileReferenceEdges,
} from "./project-edge-visitor.js";
import {
  addWrapperEdges,
  propagateModuleScopeReferenceEdges,
} from "./project-edge-propagation.js";
import type { ParsedProject, PendingWrap } from "./types.js";

export interface ProjectEdgeContext {
  root: string;
  config: ReturnType<typeof resolveProject>["config"];
  project: ParsedProject;
  program: ts.Program;
  checker: ts.TypeChecker;
  sourceFiles: ts.SourceFile[];
  files: Map<string, FileRecord>;
  fileImports: FileImportEdge[];
  symbols: Map<string, SymbolRecord>;
  edges: EdgeRecord[];
  seenEdges: Set<string>;
  seenFileImports: Set<string>;
  pendingWraps: PendingWrap[];
  declToId: Map<ts.Node, string>;
  relOf(sourceFile: ts.SourceFile): string;
  fileId(relative: string): string;
  resolveSymbolTarget(
    symbol: ts.Symbol,
    checker: ts.TypeChecker,
    declToId: Map<ts.Node, string>,
    preferAccessor?: "get" | "set"
  ): string | null;
}

/**
 * Adds file import edges, symbol import/re-export edges, reference edges,
 * module-scope propagation, and HOC wrapper edges. Phases live in
 * project-edge-collector/visitor/propagation modules.
 */
export function addImportAndWrapperEdges(context: ProjectEdgeContext): {
  addEdge: (
    fromId: string,
    toId: string,
    kind: EdgeKind,
    relative: string,
    line: number,
    via?: string
  ) => void;
} {
  const { addEdge } = createEdgeCollector({
    symbols: context.symbols,
    edges: context.edges,
    seenEdges: context.seenEdges,
  });
  const { addFileImport, resolveDynamicImport } = createFileImportCollector({
    root: context.root,
    config: context.config,
    compilerOptions: context.project.options,
    files: context.files,
    fileImports: context.fileImports,
    seenFileImports: context.seenFileImports,
    relOf: context.relOf,
  });
  const { resolveDeclarationTarget, isDirectIndexedSymbol, resolveDefaultExportOfFile } =
    createSymbolTargetResolver({
      root: context.root,
      program: context.program,
      checker: context.checker,
      declToId: context.declToId,
      resolveSymbolTarget: context.resolveSymbolTarget,
    });

  for (const sourceFile of context.sourceFiles) {
    const relative = context.relOf(sourceFile);
    const currentFileId = context.fileId(relative);
    addModuleStatementEdges(sourceFile, relative, currentFileId, {
      checker: context.checker,
      declToId: context.declToId,
      addFileImport,
      addEdge,
      resolveDeclarationTarget,
      resolveSymbolTarget: context.resolveSymbolTarget,
    });
    addSourceFileReferenceEdges(sourceFile, relative, currentFileId, {
      checker: context.checker,
      symbols: context.symbols,
      declToId: context.declToId,
      addEdge,
      resolveDeclarationTarget,
      isDirectIndexedSymbol,
      resolveDynamicImport,
    });
  }

  propagateModuleScopeReferenceEdges(context.edges, context.fileImports, addEdge);
  addWrapperEdges(context.pendingWraps, {
    checker: context.checker,
    declToId: context.declToId,
    addEdge,
    resolveDeclarationTarget,
    resolveDynamicImport,
    resolveDefaultExportOfFile,
    relOf: context.relOf,
  });

  return { addEdge };
}
