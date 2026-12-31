import path from "node:path";
import ts from "typescript";
import { normalizeNodeText } from "../hasher.js";
import type { resolveProject } from "../../util/paths.js";
import {
  deriveModuleName,
  isEntrypointFile,
  toPosix,
} from "../../util/paths.js";
import {
  countLines,
  getFileDirective,
  isDefaultExportNode,
  isExportedNode,
  isGeneratedSource,
  pascalCase,
} from "../../util/source.js";
import { TEST_FILE_RE } from "../../util/glob.js";
import { collectProjectDiagnostics } from "./project-diagnostics.js";
import { SymbolRegistrar } from "./project-symbols.js";
import { addImportAndWrapperEdges } from "./project-edges.js";
import { addStructuralImplementationEdges } from "./project-structural.js";
import {
  classApiSignature,
  classifyCallable,
  classifyClass,
  classifyInitializer,
  collectBindingElements,
  isPublicMember,
  isReactContextType,
  resolveSymbolTargetByIdentity,
  unwrapExpression,
} from "./symbol-utils.js";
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
    const ownedFiles = new Set(project.ownedFiles);
    const sourceFiles = project.ownedFiles
      .map((file) => program.getSourceFile(file))
      .filter(
        (sourceFile): sourceFile is ts.SourceFile =>
          Boolean(sourceFile) &&
          !sourceFile!.isDeclarationFile &&
          ownedFiles.has(path.resolve(sourceFile!.fileName))
      );
    const declToId = new Map<ts.Node, string>();

    const relOf = (sourceFile: ts.SourceFile): string =>
      toPosix(path.relative(context.root, sourceFile.fileName));
    const isTestFile = (sourceFile: ts.SourceFile): boolean => TEST_FILE_RE.test(relOf(sourceFile));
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
    const addSymbolDeclarations = (
      symbol: ts.Symbol | null | undefined,
      target: Set<ts.Node>
    ): void => {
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
    };

    // File records and diagnostics.
    for (const sourceFile of sourceFiles) {
      const relative = relOf(sourceFile);
      const moduleName = deriveModuleName(relative);
      const isTest = TEST_FILE_RE.test(relative);
      const generated = isGeneratedSource(sourceFile);
      const entrypoint = isEntrypointFile(relative, context.config, context.packageEntrypoints);
      const loc = countLines(sourceFile.text);
      moduleSet.add(moduleName);
      files.set(relative, {
        path: relative,
        module: moduleName,
        loc,
        prodLoc: isTest || generated ? 0 : loc,
        testLoc: isTest ? loc : 0,
        generated,
        isTest,
        isEntrypoint: entrypoint,
        directive: getFileDirective(sourceFile),
        exports: 0,
        imports: 0,
      });
    }

    const projectFileSet = new Set(sourceFiles.map((sourceFile) => path.resolve(sourceFile.fileName)));
    collectProjectDiagnostics(context, project, program, sourceFiles, fullDiagnostics, warnings, prodErrors);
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

    // Symbol extraction.
    for (const sourceFile of sourceFiles) {
      const relative = relOf(sourceFile);
      const fileExported = (node: ts.Node): boolean => isExportedNode(node);
      const defaultExported = (node: ts.Node): boolean => isDefaultExportNode(node);
      const explicitExportDeclarations = new Set<ts.Node>();
      for (const statement of sourceFile.statements) {
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          const expression = unwrapExpression(statement.expression);
          if (ts.isIdentifier(expression)) {
            addSymbolDeclarations(
              checker.getSymbolAtLocation(expression),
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
              checker.getExportSpecifierLocalTargetSymbol(specifier),
              explicitExportDeclarations
            );
          }
        }
      }

      for (const statement of sourceFile.statements) {
        if (ts.isFunctionDeclaration(statement)) {
          const name = statement.name?.text ?? pascalCase(path.basename(relative));
          const classification = classifyCallable(checker, statement, name, false, sourceFile);
          const declSig = checker.getSignatureFromDeclaration(statement);
          const signature =
            !statement.body && declSig
              ? checker.signatureToString(declSig)
              : classification.signature;
          registrar.register(
            sourceFile,
            statement,
            name,
            classification.kind,
            null,
            fileExported(statement),
            defaultExported(statement),
            classification.propsType,
            signature
          );
          continue;
        }

        if (ts.isClassDeclaration(statement)) {
          const name = statement.name?.text ?? pascalCase(path.basename(relative));
          const classInfo = classifyClass(checker, statement, sourceFile);
          const classId = registrar.register(
            sourceFile,
            statement,
            name,
            classInfo.kind,
            null,
            fileExported(statement),
            defaultExported(statement),
            classInfo.propsType,
            classInfo.signature,
            statement.members.length,
            null,
            classApiSignature(statement, sourceFile)
          );
          const seenMemberNames = new Set<string>();
          for (const member of statement.members) {
            if (ts.isConstructorDeclaration(member) && member.body) {
              const params = member.parameters
                .map((parameter) => parameter.getText(sourceFile))
                .join(", ");
              registrar.register(
                sourceFile,
                member,
                "constructor",
                "method",
                name,
                fileExported(statement) && isPublicMember(member),
                false,
                null,
                `constructor(${params})`,
                0,
                classId
              );
              continue;
            }
            if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
              const sigFromNode = checker.getSignatureFromDeclaration(member);
              const signature = sigFromNode
                ? checker.signatureToString(sigFromNode)
                : checker.typeToString(checker.getTypeAtLocation(member));
              seenMemberNames.add(member.name.text);
              registrar.register(
                sourceFile,
                member,
                member.name.text,
                "method",
                name,
                fileExported(statement) && isPublicMember(member),
                false,
                null,
                signature,
                0,
                classId
              );
              continue;
            }
            if (
              ts.isPropertyDeclaration(member) &&
              member.name &&
              ts.isIdentifier(member.name) &&
              member.initializer
            ) {
              const initializer = unwrapExpression(member.initializer);
              if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
                const signature = checker.typeToString(checker.getTypeAtLocation(member));
                seenMemberNames.add(member.name.text);
                registrar.register(
                  sourceFile,
                  member,
                  member.name.text,
                  "method",
                  name,
                  fileExported(statement) && isPublicMember(member),
                  false,
                  null,
                  signature,
                  0,
                  classId
                );
              }
              continue;
            }
            if (
              (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
              member.name &&
              ts.isIdentifier(member.name) &&
              member.body
            ) {
              const baseName = member.name.text;
              const memberName = seenMemberNames.has(baseName)
                ? `${ts.isGetAccessorDeclaration(member) ? "get" : "set"}:${baseName}`
                : baseName;
              seenMemberNames.add(baseName);
              const sigFromNode = checker.getSignatureFromDeclaration(member);
              const signature = sigFromNode
                ? checker.signatureToString(sigFromNode)
                : checker.typeToString(checker.getTypeAtLocation(member));
              registrar.register(
                sourceFile,
                member,
                memberName,
                "method",
                name,
                fileExported(statement) && isPublicMember(member),
                false,
                null,
                signature,
                0,
                classId
              );
            }
          }
          continue;
        }

        if (ts.isInterfaceDeclaration(statement)) {
          registrar.register(
            sourceFile,
            statement,
            statement.name.text,
            "interface",
            null,
            fileExported(statement),
            false,
            null,
            checker.typeToString(checker.getTypeAtLocation(statement)),
            statement.members.length,
            null,
            normalizeNodeText(statement, sourceFile)
          );
          continue;
        }

        if (ts.isTypeAliasDeclaration(statement)) {
          registrar.register(
            sourceFile,
            statement,
            statement.name.text,
            "type",
            null,
            fileExported(statement),
            false,
            null,
            checker.typeToString(checker.getTypeAtLocation(statement)),
            ts.isTypeLiteralNode(statement.type) ? statement.type.members.length : 0,
            null,
            normalizeNodeText(statement, sourceFile)
          );
          continue;
        }

        if (ts.isEnumDeclaration(statement)) {
          registrar.register(
            sourceFile,
            statement,
            statement.name.text,
            "enum",
            null,
            fileExported(statement),
            false,
            null,
            checker.typeToString(checker.getTypeAtLocation(statement)),
            statement.members.length,
            null,
            normalizeNodeText(statement, sourceFile)
          );
          continue;
        }

        if (ts.isVariableStatement(statement)) {
          const statementExported = fileExported(statement);
          for (const declaration of statement.declarationList.declarations) {
            if (!declaration.initializer) {
              if (
                ts.isIdentifier(declaration.name) &&
                (statementExported || explicitExportDeclarations.has(declaration))
              ) {
                registrar.register(
                  sourceFile,
                  declaration,
                  declaration.name.text,
                  "variable",
                  null,
                  true,
                  false,
                  null,
                  checker.typeToString(checker.getTypeAtLocation(declaration))
                );
              }
              continue;
            }
            if (!ts.isIdentifier(declaration.name)) {
              const elements = collectBindingElements(declaration.name).filter(
                (element) =>
                  ts.isIdentifier(element.name) &&
                  (statementExported || explicitExportDeclarations.has(element))
              );
              for (const element of elements) {
                if (!ts.isIdentifier(element.name)) continue;
                const bindingName = element.name.text;
                const bindingType = checker.getTypeAtLocation(element);
                if (isReactContextType(checker, bindingType)) {
                  registrar.register(
                    sourceFile,
                    element,
                    bindingName,
                    "context",
                    null,
                    true,
                    false,
                    null,
                    checker.typeToString(bindingType)
                  );
                  continue;
                }
                if (bindingType.getCallSignatures().length > 0) {
                  const callable = classifyCallable(checker, element, bindingName, false, sourceFile);
                  registrar.register(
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
                registrar.register(
                  sourceFile,
                  element,
                  bindingName,
                  "variable",
                  null,
                  true,
                  false,
                  null,
                  checker.typeToString(bindingType)
                );
              }
              continue;
            }
            const name = declaration.name.text;
            const initializer = unwrapExpression(declaration.initializer);
            const hoc = classifyInitializer(initializer, checker);
            const declaredType = checker.getTypeAtLocation(declaration);

            if (hoc.kind === "context" || isReactContextType(checker, declaredType)) {
              registrar.register(
                sourceFile,
                declaration,
                name,
                "context",
                null,
                fileExported(declaration),
                false,
                null,
                checker.typeToString(declaredType)
              );
              continue;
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
              const callable = classifyCallable(checker, declaration, name, isHoc, sourceFile);
              const id = registrar.register(
                sourceFile,
                declaration,
                name,
                callable.kind,
                null,
                fileExported(declaration),
                false,
                callable.propsType,
                callable.signature
              );
              if (hoc.inner) {
                pendingWraps.push({ fromId: id, expression: hoc.inner, sourceFile });
              }
              continue;
            }

            if (declaredType.getCallSignatures().length > 0) {
              const callable = classifyCallable(checker, declaration, name, false, sourceFile);
              if (callable.kind === "component" || callable.kind === "hook") {
                registrar.register(
                  sourceFile,
                  declaration,
                  name,
                  callable.kind,
                  null,
                  fileExported(declaration),
                  false,
                  callable.propsType,
                  callable.signature
                );
                continue;
              }
            }

            if (fileExported(declaration) || explicitExportDeclarations.has(declaration)) {
              registrar.register(
                sourceFile,
                declaration,
                name,
                "variable",
                null,
                true,
                false,
                null,
                checker.typeToString(declaredType)
              );
            }
          }
        }
      }

      // Export specifiers and default assignments. These can refer to symbols
      // declared elsewhere in the file, so they run after declaration pass.
      for (const statement of sourceFile.statements) {
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          const expression = unwrapExpression(statement.expression);
          const target = resolveDeclarationTarget(checker, expression, declToId);
          if (target) {
            declToId.set(statement, target);
            const record = symbols.get(target);
            if (record) {
              record.exported = true;
              record.defaultExport = true;
              if (files.get(record.file)?.isEntrypoint) record.isEntrypoint = true;
            }
            continue;
          }

          if (
            ts.isArrowFunction(expression) ||
            ts.isFunctionExpression(expression) ||
            ts.isClassExpression(expression) ||
            ts.isCallExpression(expression)
          ) {
            const name = pascalCase(path.basename(relative));
            const hoc = classifyInitializer(expression, checker);
            const callable = classifyCallable(
              checker,
              expression,
              name,
              hoc.kind === "memo" || hoc.kind === "forwardRef" || hoc.kind === "lazy",
              sourceFile
            );
            const id = registrar.register(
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
            declToId.set(statement, id);
            if (hoc.inner) pendingWraps.push({ fromId: id, expression: hoc.inner, sourceFile });
          }
          continue;
        }

        if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause) {
          if (ts.isNamedExports(statement.exportClause)) {
            for (const specifier of statement.exportClause.elements) {
              const local = checker.getExportSpecifierLocalTargetSymbol(specifier);
              if (!local) continue;
              const target = resolveSymbolTarget(local, checker, declToId);
              if (!target) continue;
              declToId.set(specifier, target);
              const record = symbols.get(target);
              if (!record) continue;
              record.exported = true;
              if (files.get(record.file)?.isEntrypoint) record.isEntrypoint = true;
              if (specifier.name.text === "default") {
                record.defaultExport = true;
              }
            }
          }
        }
      }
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
