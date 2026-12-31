import path from "node:path";
import ts from "typescript";
import { normalizeNodeText } from "../hasher.js";
import {
  isDefaultExportNode,
  isExportedNode,
  pascalCase,
} from "../../util/source.js";
import type { FileRecord, SymbolRecord } from "../types.js";
import type { SymbolRegistrar } from "./project-symbols.js";
import { registerClassDeclaration } from "./project-class-registration.js";
import {
  classifyCallable,
  classifyInitializer,
  collectBindingElements,
  isReactContextType,
  unwrapExpression,
} from "./symbol-utils.js";
import type { PendingWrap } from "./types.js";

export type ResolveDeclarationTargetFn = (
  targetChecker: ts.TypeChecker,
  node: ts.Node,
  declToId: Map<ts.Node, string>,
  preferAccessor?: "get" | "set"
) => string | null;

export type ResolveSymbolTargetFn = (
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  declToId: Map<ts.Node, string>,
  preferAccessor?: "get" | "set"
) => string | null;

export interface SymbolRegistrationDeps {
  checker: ts.TypeChecker;
  registrar: SymbolRegistrar;
}

export interface SymbolExtractionContext extends SymbolRegistrationDeps {
  declToId: Map<ts.Node, string>;
  files: Map<string, FileRecord>;
  symbols: Map<string, SymbolRecord>;
  pendingWraps: PendingWrap[];
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  resolveSymbolTarget: ResolveSymbolTargetFn;
}

export function addSymbolDeclarations(
  checker: ts.TypeChecker,
  symbol: ts.Symbol | null | undefined,
  target: Set<ts.Node>
): void {
  if (!symbol) return;
  let current = symbol;
  if (current.flags & ts.SymbolFlags.Alias) {
    try {
      current = checker.getAliasedSymbol(current);
    } catch {
      return;
    }
  }
  for (const declaration of current.getDeclarations() ?? []) target.add(declaration);
}

export function collectExplicitExportDeclarations(
  sourceFile: ts.SourceFile,
  context: SymbolExtractionContext
): Set<ts.Node> {
  const explicitExportDeclarations = new Set<ts.Node>();
  for (const statement of sourceFile.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = unwrapExpression(statement.expression);
      if (ts.isIdentifier(expression)) {
        addSymbolDeclarations(
          context.checker,
          context.checker.getSymbolAtLocation(expression),
          explicitExportDeclarations
        );
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const specifier of statement.exportClause.elements) {
        addSymbolDeclarations(
          context.checker,
          context.checker.getExportSpecifierLocalTargetSymbol(specifier),
          explicitExportDeclarations
        );
      }
    }
  }
  return explicitExportDeclarations;
}

export function registerFunctionDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.FunctionDeclaration,
  relative: string,
  deps: SymbolRegistrationDeps
): void {
  const name = statement.name?.text ?? pascalCase(path.basename(relative));
  const classification = classifyCallable(deps.checker, statement, name, false, sourceFile);
  const declSig = deps.checker.getSignatureFromDeclaration(statement);
  const signature =
    !statement.body && declSig
      ? deps.checker.signatureToString(declSig)
      : classification.signature;
  deps.registrar.register(
    sourceFile,
    statement,
    name,
    classification.kind,
    null,
    isExportedNode(statement),
    isDefaultExportNode(statement),
    classification.propsType,
    signature
  );
}

export function registerInterfaceDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.InterfaceDeclaration,
  deps: SymbolRegistrationDeps
): void {
  deps.registrar.register(
    sourceFile,
    statement,
    statement.name.text,
    "interface",
    null,
    isExportedNode(statement),
    false,
    null,
    deps.checker.typeToString(deps.checker.getTypeAtLocation(statement)),
    statement.members.length,
    null,
    normalizeNodeText(statement, sourceFile)
  );
}

export function registerTypeAliasDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.TypeAliasDeclaration,
  deps: SymbolRegistrationDeps
): void {
  deps.registrar.register(
    sourceFile,
    statement,
    statement.name.text,
    "type",
    null,
    isExportedNode(statement),
    false,
    null,
    deps.checker.typeToString(deps.checker.getTypeAtLocation(statement)),
    ts.isTypeLiteralNode(statement.type) ? statement.type.members.length : 0,
    null,
    normalizeNodeText(statement, sourceFile)
  );
}

export function registerEnumDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.EnumDeclaration,
  deps: SymbolRegistrationDeps
): void {
  deps.registrar.register(
    sourceFile,
    statement,
    statement.name.text,
    "enum",
    null,
    isExportedNode(statement),
    false,
    null,
    deps.checker.typeToString(deps.checker.getTypeAtLocation(statement)),
    statement.members.length,
    null,
    normalizeNodeText(statement, sourceFile)
  );
}

function registerBindingPatternDeclaration(
  sourceFile: ts.SourceFile,
  declaration: ts.VariableDeclaration,
  name: ts.BindingName,
  statementExported: boolean,
  explicitExportDeclarations: Set<ts.Node>,
  context: SymbolExtractionContext
): void {
  const elements = collectBindingElements(name).filter(
    (element) =>
      ts.isIdentifier(element.name) &&
      (statementExported || explicitExportDeclarations.has(element))
  );
  for (const element of elements) {
    if (!ts.isIdentifier(element.name)) continue;
    const bindingName = element.name.text;
    const bindingType = context.checker.getTypeAtLocation(element);
    if (isReactContextType(context.checker, bindingType)) {
      context.registrar.register(
        sourceFile,
        element,
        bindingName,
        "context",
        null,
        true,
        false,
        null,
        context.checker.typeToString(bindingType)
      );
      continue;
    }
    if (bindingType.getCallSignatures().length > 0) {
      const callable = classifyCallable(
        context.checker,
        element,
        bindingName,
        false,
        sourceFile
      );
      context.registrar.register(
        sourceFile,
        element,
        bindingName,
        callable.kind,
        null,
        true,
        false,
        callable.propsType,
        callable.signature
      );
      continue;
    }
    context.registrar.register(
      sourceFile,
      element,
      bindingName,
      "variable",
      null,
      true,
      false,
      null,
      context.checker.typeToString(bindingType)
    );
  }
}

function registerInitializedVariableDeclaration(
  sourceFile: ts.SourceFile,
  declaration: ts.VariableDeclaration,
  name: string,
  rawInitializer: ts.Expression,
  explicitExportDeclarations: Set<ts.Node>,
  context: SymbolExtractionContext
): void {
  const initializer = unwrapExpression(rawInitializer);
  const hoc = classifyInitializer(initializer, context.checker);
  const declaredType = context.checker.getTypeAtLocation(declaration);

  if (hoc.kind === "context" || isReactContextType(context.checker, declaredType)) {
    context.registrar.register(
      sourceFile,
      declaration,
      name,
      "context",
      null,
      isExportedNode(declaration),
      false,
      null,
      context.checker.typeToString(declaredType)
    );
    return;
  }

  if (
    hoc.kind === "memo" ||
    hoc.kind === "forwardRef" ||
    hoc.kind === "lazy" ||
    ts.isArrowFunction(initializer) ||
    ts.isFunctionExpression(initializer) ||
    ts.isClassExpression(initializer)
  ) {
    const isHoc = hoc.kind !== "expression";
    const callable = classifyCallable(
      context.checker,
      declaration,
      name,
      isHoc,
      sourceFile
    );
    const id = context.registrar.register(
      sourceFile,
      declaration,
      name,
      callable.kind,
      null,
      isExportedNode(declaration),
      false,
      callable.propsType,
      callable.signature
    );
    if (hoc.inner) {
      context.pendingWraps.push({ fromId: id, expression: hoc.inner, sourceFile });
    }
    return;
  }

  if (declaredType.getCallSignatures().length > 0) {
    const callable = classifyCallable(
      context.checker,
      declaration,
      name,
      false,
      sourceFile
    );
    if (callable.kind === "component" || callable.kind === "hook") {
      context.registrar.register(
        sourceFile,
        declaration,
        name,
        callable.kind,
        null,
        isExportedNode(declaration),
        false,
        callable.propsType,
        callable.signature
      );
      return;
    }
  }

  if (
    isExportedNode(declaration) ||
    explicitExportDeclarations.has(declaration)
  ) {
    context.registrar.register(
      sourceFile,
      declaration,
      name,
      "variable",
      null,
      true,
      false,
      null,
      context.checker.typeToString(declaredType)
    );
  }
}

function registerVariableDeclaration(
  sourceFile: ts.SourceFile,
  declaration: ts.VariableDeclaration,
  statementExported: boolean,
  explicitExportDeclarations: Set<ts.Node>,
  context: SymbolExtractionContext
): void {
  if (!declaration.initializer) {
    if (
      ts.isIdentifier(declaration.name) &&
      (statementExported || explicitExportDeclarations.has(declaration))
    ) {
      context.registrar.register(
        sourceFile,
        declaration,
        declaration.name.text,
        "variable",
        null,
        true,
        false,
        null,
        context.checker.typeToString(context.checker.getTypeAtLocation(declaration))
      );
    }
    return;
  }
  if (!ts.isIdentifier(declaration.name)) {
    registerBindingPatternDeclaration(
      sourceFile,
      declaration,
      declaration.name,
      statementExported,
      explicitExportDeclarations,
      context
    );
    return;
  }
  registerInitializedVariableDeclaration(
    sourceFile,
    declaration,
    declaration.name.text,
    declaration.initializer,
    explicitExportDeclarations,
    context
  );
}

export function registerVariableStatement(
  sourceFile: ts.SourceFile,
  statement: ts.VariableStatement,
  explicitExportDeclarations: Set<ts.Node>,
  context: SymbolExtractionContext
): void {
  const statementExported = isExportedNode(statement);
  for (const declaration of statement.declarationList.declarations) {
    registerVariableDeclaration(
      sourceFile,
      declaration,
      statementExported,
      explicitExportDeclarations,
      context
    );
  }
}

export function registerDeclarationStatement(
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  relative: string,
  explicitExportDeclarations: Set<ts.Node>,
  context: SymbolExtractionContext
): void {
  if (ts.isFunctionDeclaration(statement)) {
    registerFunctionDeclaration(sourceFile, statement, relative, context);
    return;
  }
  if (ts.isClassDeclaration(statement)) {
    registerClassDeclaration(sourceFile, statement, relative, context);
    return;
  }
  if (ts.isInterfaceDeclaration(statement)) {
    registerInterfaceDeclaration(sourceFile, statement, context);
    return;
  }
  if (ts.isTypeAliasDeclaration(statement)) {
    registerTypeAliasDeclaration(sourceFile, statement, context);
    return;
  }
  if (ts.isEnumDeclaration(statement)) {
    registerEnumDeclaration(sourceFile, statement, context);
    return;
  }
  if (ts.isVariableStatement(statement)) {
    registerVariableStatement(
      sourceFile,
      statement,
      explicitExportDeclarations,
      context
    );
  }
}

export function registerExportAssignment(
  sourceFile: ts.SourceFile,
  statement: ts.ExportAssignment,
  relative: string,
  context: SymbolExtractionContext
): void {
  const expression = unwrapExpression(statement.expression);
  const target = context.resolveDeclarationTarget(
    context.checker,
    expression,
    context.declToId
  );
  if (target) {
    context.declToId.set(statement, target);
    const record = context.symbols.get(target);
    if (record) {
      record.exported = true;
      record.defaultExport = true;
      if (context.files.get(record.file)?.isEntrypoint) record.isEntrypoint = true;
    }
    return;
  }

  if (
    ts.isArrowFunction(expression) ||
    ts.isFunctionExpression(expression) ||
    ts.isClassExpression(expression) ||
    ts.isCallExpression(expression)
  ) {
    const name = pascalCase(path.basename(relative));
    const hoc = classifyInitializer(expression, context.checker);
    const callable = classifyCallable(
      context.checker,
      expression,
      name,
      hoc.kind === "memo" || hoc.kind === "forwardRef" || hoc.kind === "lazy",
      sourceFile
    );
    const id = context.registrar.register(
      sourceFile,
      expression,
      name,
      callable.kind,
      null,
      true,
      true,
      callable.propsType,
      callable.signature
    );
    context.declToId.set(statement, id);
    if (hoc.inner) {
      context.pendingWraps.push({ fromId: id, expression: hoc.inner, sourceFile });
    }
  }
}

export function registerLocalExportDeclaration(
  statement: ts.ExportDeclaration,
  context: SymbolExtractionContext
): void {
  if (
    statement.moduleSpecifier ||
    !statement.exportClause ||
    !ts.isNamedExports(statement.exportClause)
  ) {
    return;
  }
  for (const specifier of statement.exportClause.elements) {
    const local = context.checker.getExportSpecifierLocalTargetSymbol(specifier);
    if (!local) continue;
    const target = context.resolveSymbolTarget(local, context.checker, context.declToId);
    if (!target) continue;
    context.declToId.set(specifier, target);
    const record = context.symbols.get(target);
    if (!record) continue;
    record.exported = true;
    if (context.files.get(record.file)?.isEntrypoint) record.isEntrypoint = true;
    if (specifier.name.text === "default") {
      record.defaultExport = true;
    }
  }
}

export function registerExportStatements(
  sourceFile: ts.SourceFile,
  relative: string,
  context: SymbolExtractionContext
): void {
  for (const statement of sourceFile.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      registerExportAssignment(sourceFile, statement, relative, context);
      continue;
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      registerLocalExportDeclaration(statement, context);
    }
  }
}

export function indexSourceFileSymbols(
  sourceFile: ts.SourceFile,
  relative: string,
  context: SymbolExtractionContext
): void {
  const explicitExportDeclarations = collectExplicitExportDeclarations(
    sourceFile,
    context
  );
  for (const statement of sourceFile.statements) {
    registerDeclarationStatement(
      sourceFile,
      statement,
      relative,
      explicitExportDeclarations,
      context
    );
  }
  registerExportStatements(sourceFile, relative, context);
}
