import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { canonicalPath } from "./symbol-utils.js";
import type { ParsedProject } from "./types.js";

export interface LanguageServiceOptions {
  root: string;
  fileVersions: ReadonlyMap<string, number>;
  scriptSnapshots: Map<string, { version: string; snapshot: ts.IScriptSnapshot }>;
  documentRegistry: ts.DocumentRegistry;
}

const defaultLibDirectory = canonicalPath(path.dirname(ts.getDefaultLibFilePath({})));
const normalizeRegistryPath = (filePath: string): string => {
  const resolved = path.resolve(filePath);
  return ts.sys.useCaseSensitiveFileNames ? resolved : resolved.toLowerCase();
};
const normalizedDefaultLibDirectory = normalizeRegistryPath(defaultLibDirectory);

/** True for the TypeScript compiler's built-in lib.*.d.ts files. */
export function isTypeScriptDefaultLibFile(fileName: string): boolean {
  const resolved = path.resolve(fileName);
  return (
    normalizeRegistryPath(path.dirname(resolved)) === normalizedDefaultLibDirectory &&
    /^lib(?:\..+)?\.d\.ts$/i.test(path.basename(resolved))
  );
}

/**
 * Creates a document registry that keeps parsed built-in lib source files
 * alive across the per-project language services created inside one worker
 * (or one main-process indexer). Non-lib documents are released on dispose as
 * usual, so project source ASTs are still dropped promptly.
 */
export function createLanguageServiceDocumentRegistry(): ts.DocumentRegistry {
  const inner = ts.createDocumentRegistry();
  const registry: ts.DocumentRegistry = {
    acquireDocument: (
      fileName,
      compilationSettingsOrHost,
      scriptSnapshot,
      version,
      scriptKind,
      sourceFileOptions
    ) =>
      inner.acquireDocument(
        fileName,
        compilationSettingsOrHost,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions
      ),
    acquireDocumentWithKey: (
      fileName,
      filePath,
      compilationSettingsOrHost,
      key,
      scriptSnapshot,
      version,
      scriptKind,
      sourceFileOptions
    ) =>
      inner.acquireDocumentWithKey(
        fileName,
        filePath,
        compilationSettingsOrHost,
        key,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions
      ),
    updateDocument: (
      fileName,
      compilationSettingsOrHost,
      scriptSnapshot,
      version,
      scriptKind,
      sourceFileOptions
    ) =>
      inner.updateDocument(
        fileName,
        compilationSettingsOrHost,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions
      ),
    updateDocumentWithKey: (
      fileName,
      filePath,
      compilationSettingsOrHost,
      key,
      scriptSnapshot,
      version,
      scriptKind,
      sourceFileOptions
    ) =>
      inner.updateDocumentWithKey(
        fileName,
        filePath,
        compilationSettingsOrHost,
        key,
        scriptSnapshot,
        version,
        scriptKind,
        sourceFileOptions
      ),
    getKeyForCompilationSettings: (settings) =>
      inner.getKeyForCompilationSettings(settings),
    releaseDocument: (
      fileName: string,
      compilationSettings: ts.CompilerOptions,
      scriptKind?: ts.ScriptKind,
      impliedNodeFormat?: ts.ResolutionMode
    ): void => {
      if (isTypeScriptDefaultLibFile(fileName)) return;
      if (scriptKind === undefined) {
        inner.releaseDocument(fileName, compilationSettings);
      } else if (impliedNodeFormat === undefined) {
        inner.releaseDocument(fileName, compilationSettings, scriptKind);
      } else {
        inner.releaseDocument(fileName, compilationSettings, scriptKind, impliedNodeFormat);
      }
    },
    releaseDocumentWithKey: (
      filePath: ts.Path,
      key: ts.DocumentRegistryBucketKey,
      scriptKind?: ts.ScriptKind,
      impliedNodeFormat?: ts.ResolutionMode
    ): void => {
      if (isTypeScriptDefaultLibFile(filePath)) return;
      if (scriptKind === undefined) {
        inner.releaseDocumentWithKey(filePath, key);
      } else if (impliedNodeFormat === undefined) {
        inner.releaseDocumentWithKey(filePath, key, scriptKind);
      } else {
        inner.releaseDocumentWithKey(filePath, key, scriptKind, impliedNodeFormat);
      }
    },
    reportStats: () => inner.reportStats(),
  };
  return registry;
}

export function createLanguageService(
  project: ParsedProject,
  options: LanguageServiceOptions
): ts.LanguageService {
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => project.programFiles,
    getScriptVersion: (fileName) => {
      const absolute = path.resolve(fileName);
      const canonical = canonicalPath(absolute);
      return String(
        options.fileVersions.get(canonical) ??
          options.fileVersions.get(absolute) ??
          0
      );
    },
    getScriptSnapshot: (fileName) => {
      const absolute = path.resolve(fileName);
      const canonical = canonicalPath(absolute);
      const version = String(
        options.fileVersions.get(canonical) ??
          options.fileVersions.get(absolute) ??
          0
      );
      const cached = options.scriptSnapshots.get(canonical);
      if (cached && cached.version === version) return cached.snapshot;
      if (!fs.existsSync(absolute)) return undefined;
      const text = fs.readFileSync(absolute, "utf8");
      const snapshot = ts.ScriptSnapshot.fromString(text);
      options.scriptSnapshots.set(canonical, { version, snapshot });
      return snapshot;
    },
    getCurrentDirectory: () => options.root,
    getCompilationSettings: () => project.options,
    getDefaultLibFileName: (compilerOptions) => ts.getDefaultLibFilePath(compilerOptions),
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: (...args) => ts.sys.readDirectory(...args).sort(),
    directoryExists: ts.sys.directoryExists,
    getDirectories: (directory) => ts.sys.getDirectories(directory).sort(),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => ts.sys.newLine,
  };
  return ts.createLanguageService(host, options.documentRegistry);
}
