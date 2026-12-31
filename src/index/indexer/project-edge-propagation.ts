import ts from "typescript";
import type { EdgeRecord, FileImportEdge } from "../types.js";
import { lineOf, unwrapExpression } from "./symbol-utils.js";
import type {
  AddEdgeFn,
  ResolveDeclarationTargetFn,
} from "./project-edge-collector.js";
import type { PendingWrap } from "./types.js";

/**
 * Importing a module evaluates its module scope. Propagate module-level
 * reference edges from imported files onto the importing file node so
 * dead-code reachability can follow values used at module scope even for
 * side-effect-only imports or modules without exported symbols.
 */
export function propagateModuleScopeReferenceEdges(
  edges: EdgeRecord[],
  fileImports: FileImportEdge[],
  addEdge: AddEdgeFn
): void {
  const moduleTargets = new Map<string, EdgeRecord[]>();
  for (const edge of edges) {
    if (!edge.fromId.startsWith("file:")) continue;
    if (edge.kind === "imports" || edge.kind === "re_exports") continue;
    const fromFile = edge.fromId.slice("file:".length);
    const list = moduleTargets.get(fromFile) ?? [];
    list.push(edge);
    moduleTargets.set(fromFile, list);
  }
  for (const importEdge of fileImports) {
    if (importEdge.typeOnly || importEdge.fromFile === importEdge.toFile) continue;
    for (const edge of moduleTargets.get(importEdge.toFile) ?? []) {
      addEdge(
        `file:${importEdge.fromFile}`,
        edge.toId,
        edge.kind,
        edge.file,
        edge.line
      );
    }
  }
}

export interface WrapperEdgeDeps {
  checker: ts.TypeChecker;
  declToId: Map<ts.Node, string>;
  addEdge: AddEdgeFn;
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  resolveDynamicImport(
    sourceFile: ts.SourceFile,
    call: ts.CallExpression
  ): string | null;
  resolveDefaultExportOfFile(relative: string): string | null;
  relOf(sourceFile: ts.SourceFile): string;
}

/** HOC wrapper edges (memo/forwardRef/fragment wrappers and React.lazy). */
export function addWrapperEdges(
  pendingWraps: PendingWrap[],
  deps: WrapperEdgeDeps
): void {
  for (const pending of pendingWraps) {
    const internal = unwrapExpression(pending.expression);
    const target = deps.resolveDeclarationTarget(
      deps.checker,
      internal,
      deps.declToId
    );
    if (target) {
      deps.addEdge(
        pending.fromId,
        target,
        "wraps",
        deps.relOf(pending.sourceFile),
        lineOf(pending.sourceFile, pending.expression)
      );
      continue;
    }
    if (
      ts.isCallExpression(internal) &&
      internal.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const file = deps.resolveDynamicImport(pending.sourceFile, internal);
      if (file) {
        const targetFromFile = deps.resolveDefaultExportOfFile(file);
        if (targetFromFile) {
          deps.addEdge(
            pending.fromId,
            targetFromFile,
            "wraps",
            deps.relOf(pending.sourceFile),
            lineOf(pending.sourceFile, pending.expression)
          );
        }
      }
    }
  }
}
