import path from "node:path";
import ts from "typescript";
import { TEST_FILE_RE } from "../../util/glob.js";
import {
  deriveModuleName,
  isExcluded,
  isSourceFile,
  toPosix,
} from "../../util/paths.js";
import type { resolveProject } from "../../util/paths.js";
import type {
  EdgeKind,
  EdgeRecord,
  FileImportEdge,
  FileRecord,
  SymbolRecord,
} from "../types.js";
import { lineOf, symbolIdForDeclaration } from "./symbol-utils.js";

export type AddEdgeFn = (
  fromId: string,
  toId: string,
  kind: EdgeKind,
  relative: string,
  line: number,
  via?: string
) => void;

export type ResolveSymbolTargetFn = (
  symbol: ts.Symbol,
  checker: ts.TypeChecker,
  declToId: Map<ts.Node, string>,
  preferAccessor?: "get" | "set"
) => string | null;

export type ResolveDeclarationTargetFn = (
  targetChecker: ts.TypeChecker,
  node: ts.Node,
  targetDeclToId: Map<ts.Node, string>,
  preferAccessor?: "get" | "set"
) => string | null;

export function createEdgeCollector(deps: {
  symbols: Map<string, SymbolRecord>;
  edges: EdgeRecord[];
  seenEdges: Set<string>;
}): { addEdge: AddEdgeFn } {
  const { symbols, edges, seenEdges } = deps;
  const addEdge: AddEdgeFn = (fromId, toId, kind, relative, line, via) => {
    if (fromId === toId) return;
    if (!fromId.startsWith("file:") && !symbols.has(fromId)) return;
    const key = `${fromId}|${toId}|${kind}|${relative}:${line}|${via ?? ""}`;
    if (seenEdges.has(key)) return;
    seenEdges.add(key);
    edges.push({ fromId, toId, kind, file: relative, line, ...(via ? { via } : {}) });
  };
  return { addEdge };
}

export interface ModuleResolverDeps {
  root: string;
  config: ReturnType<typeof resolveProject>["config"];
  compilerOptions: ts.CompilerOptions;
}

export function createModuleResolver(deps: ModuleResolverDeps): {
  addModuleResolution(sourceFile: ts.SourceFile, specifier: string): string | null;
} {
  const { root, config, compilerOptions } = deps;
  const moduleResolutionCache = ts.createModuleResolutionCache(
    root,
    (fileName) => (ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase()),
    compilerOptions
  );
  const moduleResolutionHost: ts.ModuleResolutionHost = {
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    directoryExists: ts.sys.directoryExists,
    getDirectories: (directory) => ts.sys.getDirectories(directory).sort(),
    realpath: ts.sys.realpath,
  };

  const addModuleResolution = (sourceFile: ts.SourceFile, specifier: string): string | null => {
    const resolved = ts.resolveModuleName(
      specifier,
      sourceFile.fileName,
      compilerOptions,
      moduleResolutionHost,
      moduleResolutionCache
    ).resolvedModule;
    if (!resolved) return null;
    const absolute = path.resolve(resolved.resolvedFileName);
    const relative = toPosix(path.relative(root, absolute));
    if (relative.startsWith("..") || !isSourceFile(relative)) return null;
    if (isExcluded(relative, config)) return null;
    return relative;
  };
  return { addModuleResolution };
}

export interface FileImportCollectorDeps extends ModuleResolverDeps {
  files: Map<string, FileRecord>;
  fileImports: FileImportEdge[];
  seenFileImports: Set<string>;
  relOf(sourceFile: ts.SourceFile): string;
}

export function createFileImportCollector(deps: FileImportCollectorDeps): {
  addFileImport(
    sourceFile: ts.SourceFile,
    specifier: string,
    line: number,
    typeOnly: boolean
  ): string | null;
  resolveDynamicImport(
    sourceFile: ts.SourceFile,
    call: ts.CallExpression
  ): string | null;
} {
  const { files, fileImports, seenFileImports, relOf } = deps;
  const { addModuleResolution } = createModuleResolver(deps);

  const addFileImport = (
    sourceFile: ts.SourceFile,
    specifier: string,
    line: number,
    typeOnly: boolean
  ): string | null => {
    const fromFile = relOf(sourceFile);
    const toFile = addModuleResolution(sourceFile, specifier);
    if (!toFile || toFile === fromFile) return toFile;
    const key = `${fromFile}|${toFile}|${line}|${typeOnly ? "type" : "value"}`;
    if (seenFileImports.has(key)) return toFile;
    seenFileImports.add(key);
    fileImports.push({
      fromFile,
      toFile,
      specifier,
      line,
      fromModule: deriveModuleName(fromFile),
      toModule: deriveModuleName(toFile),
      typeOnly,
      isTest: TEST_FILE_RE.test(fromFile),
    });
    const record = files.get(fromFile);
    if (record) record.imports++;
    return toFile;
  };

  const resolveDynamicImport = (
    sourceFile: ts.SourceFile,
    call: ts.CallExpression
  ): string | null => {
    if (call.arguments.length === 0) return null;
    const argument = call.arguments[0]!;
    if (!ts.isStringLiteralLike(argument)) return null;
    return addFileImport(sourceFile, argument.text, lineOf(sourceFile, call), false);
  };

  return { addFileImport, resolveDynamicImport };
}

export interface SymbolTargetResolverDeps {
  root: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  declToId: Map<ts.Node, string>;
  resolveSymbolTarget: ResolveSymbolTargetFn;
}

export function createSymbolTargetResolver(deps: SymbolTargetResolverDeps): {
  resolveDeclarationTarget: ResolveDeclarationTargetFn;
  isDirectIndexedSymbol(symbol: ts.Symbol | undefined): boolean;
  resolveDefaultExportOfFile(relative: string): string | null;
} {
  const { root, program, checker, declToId, resolveSymbolTarget } = deps;

  const resolveDeclarationTarget: ResolveDeclarationTargetFn = (
    targetChecker,
    node,
    targetDeclToId,
    preferAccessor
  ) => {
    const symbol = targetChecker.getSymbolAtLocation(node);
    return symbol
      ? resolveSymbolTarget(symbol, targetChecker, targetDeclToId, preferAccessor)
      : null;
  };

  const unwrapSymbol = (symbol: ts.Symbol | undefined): ts.Symbol | undefined => {
    if (!symbol) return undefined;
    let current = symbol;
    if (current.flags & ts.SymbolFlags.Alias) {
      try {
        current = checker.getAliasedSymbol(current);
      } catch {
        return current;
      }
    }
    return current;
  };

  const isDirectIndexedSymbol = (symbol: ts.Symbol | undefined): boolean => {
    const current = unwrapSymbol(symbol);
    if (!current) return false;
    return (current.getDeclarations() ?? []).some(
      (declaration) =>
        declToId.has(declaration) ||
        symbolIdForDeclaration(declaration, root) !== null
    );
  };

  const resolveDefaultExportOfFile = (relative: string): string | null => {
    const absolute = path.resolve(root, relative);
    const sourceFile = program.getSourceFile(absolute);
    if (!sourceFile) return null;
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) return null;
    let exported: ts.Symbol[];
    try {
      exported = checker.getExportsOfModule(moduleSymbol);
    } catch {
      return null;
    }
    const preferred = exported.find((symbol) => symbol.name === "default") ?? exported[0];
    return preferred ? resolveSymbolTarget(preferred, checker, declToId) : null;
  };

  return { resolveDeclarationTarget, isDirectIndexedSymbol, resolveDefaultExportOfFile };
}
