import ts from "typescript";
import type { SymbolRecord } from "../types.js";
import {
  isReactSymbolOrigin,
  isReferenceIdentifier,
  isTypeOnlyExport,
  isTypeOnlyImport,
  lineOf,
  resolvedSymbolName,
} from "./symbol-utils.js";
import type {
  AddEdgeFn,
  ResolveDeclarationTargetFn,
  ResolveSymbolTargetFn,
} from "./project-edge-collector.js";

export interface ModuleStatementDeps {
  checker: ts.TypeChecker;
  declToId: Map<ts.Node, string>;
  addFileImport(
    sourceFile: ts.SourceFile,
    specifier: string,
    line: number,
    typeOnly: boolean
  ): string | null;
  addEdge: AddEdgeFn;
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  resolveSymbolTarget: ResolveSymbolTargetFn;
}

export function addImportDeclarationEdges(
  sourceFile: ts.SourceFile,
  statement: ts.ImportDeclaration,
  relative: string,
  currentFileId: string,
  deps: ModuleStatementDeps
): void {
  const line = lineOf(sourceFile, statement);
  const specifier = ts.isStringLiteral(statement.moduleSpecifier)
    ? statement.moduleSpecifier.text
    : "";
  if (specifier) {
    deps.addFileImport(sourceFile, specifier, line, isTypeOnlyImport(statement));
  }
  if (!statement.importClause) return;
  const bindings: ts.Node[] = [];
  if (statement.importClause.name) bindings.push(statement.importClause.name);
  const namedBindings = statement.importClause.namedBindings;
  if (namedBindings) {
    if (ts.isNamedImports(namedBindings)) {
      for (const element of namedBindings.elements) bindings.push(element.name);
    } else {
      bindings.push(namedBindings.name);
    }
  }
  for (const binding of bindings) {
    const target = deps.resolveDeclarationTarget(deps.checker, binding, deps.declToId);
    if (target) deps.addEdge(currentFileId, target, "imports", relative, line);
  }
}

export function addExportDeclarationEdges(
  sourceFile: ts.SourceFile,
  statement: ts.ExportDeclaration,
  relative: string,
  currentFileId: string,
  deps: ModuleStatementDeps
): void {
  const line = lineOf(sourceFile, statement);
  const specifier =
    statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : null;
  if (specifier) {
    deps.addFileImport(sourceFile, specifier, line, isTypeOnlyExport(statement));
  }
  if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
    for (const element of statement.exportClause.elements) {
      const symbol = deps.checker.getSymbolAtLocation(element.name);
      const target = symbol
        ? deps.resolveSymbolTarget(symbol, deps.checker, deps.declToId)
        : null;
      if (!target) continue;
      deps.declToId.set(element, target);
      deps.addEdge(currentFileId, target, "re_exports", relative, line);
    }
  } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
    // Namespace re-exports are represented by the file import edge.
  } else if (!statement.exportClause && specifier) {
    const moduleSymbol = deps.checker.getSymbolAtLocation(statement.moduleSpecifier!);
    if (moduleSymbol) {
      try {
        for (const exported of deps.checker.getExportsOfModule(moduleSymbol)) {
          const target = deps.resolveSymbolTarget(exported, deps.checker, deps.declToId);
          if (target) deps.addEdge(currentFileId, target, "re_exports", relative, line);
        }
      } catch {
        // Ignore unresolvable export stars.
      }
    }
  }
}

export function addModuleStatementEdges(
  sourceFile: ts.SourceFile,
  relative: string,
  currentFileId: string,
  deps: ModuleStatementDeps
): void {
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      addImportDeclarationEdges(sourceFile, statement, relative, currentFileId, deps);
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      addExportDeclarationEdges(sourceFile, statement, relative, currentFileId, deps);
    }
  }
}

export interface ReferenceEdgeState {
  sourceFile: ts.SourceFile;
  relative: string;
  checker: ts.TypeChecker;
  symbols: Map<string, SymbolRecord>;
  declToId: Map<ts.Node, string>;
  skipReferenceNodes: Set<ts.Node>;
  addEdge: AddEdgeFn;
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  isDirectIndexedSymbol(symbol: ts.Symbol | undefined): boolean;
  resolveDynamicImport(
    sourceFile: ts.SourceFile,
    call: ts.CallExpression
  ): string | null;
}

export interface ReferenceVisitorDeps {
  checker: ts.TypeChecker;
  symbols: Map<string, SymbolRecord>;
  declToId: Map<ts.Node, string>;
  addEdge: AddEdgeFn;
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  isDirectIndexedSymbol(symbol: ts.Symbol | undefined): boolean;
  resolveDynamicImport(
    sourceFile: ts.SourceFile,
    call: ts.CallExpression
  ): string | null;
}

export type ReferenceNodeHandler = (
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
) => void;

type PropertyAccessMode = "read" | "write" | "readwrite";

function propertyAccessMode(node: ts.PropertyAccessExpression): PropertyAccessMode {
  let current: ts.Node = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent))
  ) {
    current = current.parent;
  }
  const parent = current.parent;
  if (!parent) return "read";
  if (ts.isBinaryExpression(parent) && parent.left === current) {
    const operator = parent.operatorToken.kind;
    if (operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment) {
      return operator === ts.SyntaxKind.EqualsToken ? "write" : "readwrite";
    }
  }
  if (
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return "readwrite";
  }
  return "read";
}

function isContextArgument(
  checker: ts.TypeChecker,
  argument: ts.Expression,
  targetId: string,
  symbols: Map<string, SymbolRecord>
): boolean {
  if (symbols.get(targetId)?.kind === "context") return true;
  const typeText = checker.typeToString(checker.getTypeAtLocation(argument));
  return /(^|[.\s<|&])Context(?=$|[.\s<|&>])/.test(typeText);
}

export function handleJsxTagReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
  const tag = node.tagName;
  if (ts.isPropertyAccessExpression(tag)) {
    const last = tag.name.text;
    if (last === "Provider") {
      const contextId = state.resolveDeclarationTarget(
        state.checker,
        tag.expression,
        state.declToId
      );
      if (contextId) {
        state.addEdge(currentId, contextId, "provides_context", state.relative, line);
        state.skipReferenceNodes.add(tag.expression);
      }
    } else if (last === "Consumer") {
      const contextId = state.resolveDeclarationTarget(
        state.checker,
        tag.expression,
        state.declToId
      );
      if (contextId) {
        state.addEdge(currentId, contextId, "consumes_context", state.relative, line);
        state.skipReferenceNodes.add(tag.expression);
      }
    } else {
      const target = state.resolveDeclarationTarget(state.checker, tag, state.declToId);
      if (target) {
        const kind =
          state.symbols.get(target)?.kind === "context" ? "provides_context" : "renders";
        state.addEdge(currentId, target, kind, state.relative, line);
        state.skipReferenceNodes.add(tag);
      }
    }
  } else if (ts.isIdentifier(tag)) {
    const text = tag.text;
    if (/^[A-Z]/.test(text)) {
      const target = state.resolveDeclarationTarget(state.checker, tag, state.declToId);
      if (target) {
        const kind =
          state.symbols.get(target)?.kind === "context" ? "provides_context" : "renders";
        state.addEdge(currentId, target, kind, state.relative, line);
        state.skipReferenceNodes.add(tag);
      }
    }
  }
}

export function handleCallReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isCallExpression(node)) return;
  const sourceFile = state.sourceFile;
  const calleeText = node.expression.getText(sourceFile);
  const calleeName = resolvedSymbolName(state.checker, node.expression) ?? calleeText.split(".").pop();
  if ((calleeName === "useContext" || calleeName === "use") && node.arguments.length > 0) {
    const firstArg = node.arguments[0]!;
    const contextId = state.resolveDeclarationTarget(state.checker, firstArg, state.declToId);
    if (
      contextId &&
      isContextArgument(state.checker, firstArg, contextId, state.symbols) &&
      isReactSymbolOrigin(state.checker, node.expression)
    ) {
      state.addEdge(currentId, contextId, "consumes_context", state.relative, line);
      state.skipReferenceNodes.add(firstArg);
    }
  }

  if (calleeName === "createElement" && node.arguments.length > 0) {
    const firstArg = node.arguments[0]!;
    const target = state.resolveDeclarationTarget(state.checker, firstArg, state.declToId);
    if (target && isReactSymbolOrigin(state.checker, node.expression)) {
      state.addEdge(currentId, target, "renders", state.relative, line);
      state.skipReferenceNodes.add(firstArg);
    }
  }

  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    state.resolveDynamicImport(sourceFile, node);
  } else {
    const target = state.resolveDeclarationTarget(
      state.checker,
      node.expression,
      state.declToId
    );
    if (target) {
      const targetKind = state.symbols.get(target)?.kind;
      const kind = targetKind === "hook" ? "uses_hook" : "calls";
      state.addEdge(currentId, target, kind, state.relative, line);
    }
  }
  state.skipReferenceNodes.add(node.expression);
}

export function handleClassHeritageReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
  for (const heritage of node.heritageClauses ?? []) {
    for (const type of heritage.types) {
      const target = state.resolveDeclarationTarget(
        state.checker,
        type.expression,
        state.declToId
      );
      if (target) {
        state.addEdge(
          currentId,
          target,
          "implements",
          state.relative,
          line,
          heritage.token === ts.SyntaxKind.ImplementsKeyword ? "implements" : "extends"
        );
        state.skipReferenceNodes.add(type.expression);
      }
    }
  }
}

export function handleTaggedTemplateReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isTaggedTemplateExpression(node)) return;
  const target = state.resolveDeclarationTarget(state.checker, node.tag, state.declToId);
  if (target) {
    const targetKind = state.symbols.get(target)?.kind;
    const kind = targetKind === "hook" ? "uses_hook" : "calls";
    state.addEdge(currentId, target, kind, state.relative, line);
  }
  state.skipReferenceNodes.add(node.tag);
}

export function handlePropertyAccessReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isPropertyAccessExpression(node)) return;
  // Bare property reads (getters, fields, methods used as values) get
  // a references edge; callees are covered by the calls edge above and
  // JSX/tag positions by their dedicated handling.
  const parent = node.parent;
  const handledElsewhere =
    (ts.isCallExpression(parent) && parent.expression === node) ||
    ts.isJsxOpeningElement(parent) ||
    ts.isJsxSelfClosingElement(parent) ||
    ts.isTaggedTemplateExpression(parent);
  if (handledElsewhere) return;
  const mode = propertyAccessMode(node);
  const propertySymbol =
    state.checker.getSymbolAtLocation(node) ?? state.checker.getSymbolAtLocation(node.name);
  const accessors: Array<"get" | "set"> =
    mode === "write" ? ["set"] : mode === "readwrite" ? ["set", "get"] : ["get"];
  const targets = accessors.map((preferAccessor) =>
    state.resolveDeclarationTarget(
      state.checker,
      node,
      state.declToId,
      preferAccessor
    )
  );
  // Only emit when the access resolves directly to an indexed symbol.
  // Accesses to unindexed fields/members fall back to the containing
  // class/interface, which would pollute that type's references with
  // every property read.
  if (state.isDirectIndexedSymbol(propertySymbol) && targets.some(Boolean)) {
    for (const target of targets) {
      if (target) {
        state.addEdge(currentId, target, "references", state.relative, line);
      }
    }
    state.skipReferenceNodes.add(node.name);
  }
}

export function handleQualifiedNameReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (!ts.isQualifiedName(node)) return;
  const target = state.resolveDeclarationTarget(state.checker, node, state.declToId);
  const symbol = state.checker.getSymbolAtLocation(node);
  if (target && state.isDirectIndexedSymbol(symbol)) {
    state.addEdge(currentId, target, "references", state.relative, line);
    state.skipReferenceNodes.add(node.right);
  }
}

export function handleIdentifierReference(
  node: ts.Node,
  currentId: string,
  line: number,
  state: ReferenceEdgeState
): void {
  if (
    !ts.isIdentifier(node) ||
    state.skipReferenceNodes.has(node) ||
    !isReferenceIdentifier(node)
  ) {
    return;
  }
  const target = state.resolveDeclarationTarget(state.checker, node, state.declToId);
  if (target) {
    state.addEdge(currentId, target, "references", state.relative, line);
  }
}

export const REFERENCE_NODE_HANDLERS: readonly ReferenceNodeHandler[] = [
  handleJsxTagReference,
  handleCallReference,
  handleClassHeritageReference,
  handleTaggedTemplateReference,
  handlePropertyAccessReference,
  handleQualifiedNameReference,
  handleIdentifierReference,
];

export function addSourceFileReferenceEdges(
  sourceFile: ts.SourceFile,
  relative: string,
  currentFileId: string,
  deps: ReferenceVisitorDeps
): void {
  const skipReferenceNodes = new Set<ts.Node>();
  const state: ReferenceEdgeState = {
    sourceFile,
    relative,
    ...deps,
    skipReferenceNodes,
  };
  const visit = (node: ts.Node, enclosingId: string): void => {
    const directId = deps.declToId.get(node);
    const currentId = directId ?? enclosingId;
    const line = lineOf(sourceFile, node);
    for (const handler of REFERENCE_NODE_HANDLERS) {
      handler(node, currentId, line, state);
    }
    ts.forEachChild(node, (child) => visit(child, currentId));
  };
  visit(sourceFile, currentFileId);
}
