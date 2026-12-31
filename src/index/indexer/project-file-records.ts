import path from "node:path";
import type ts from "typescript";
import type { resolveProject } from "../../util/paths.js";
import { deriveModuleName, isEntrypointFile } from "../../util/paths.js";
import { TEST_FILE_RE } from "../../util/glob.js";
import {
  countLines,
  getFileDirective,
  isGeneratedSource,
} from "../../util/source.js";
import type { FileRecord } from "../types.js";

export function collectOwnedSourceFiles(
  program: ts.Program,
  ownedFiles: string[]
): ts.SourceFile[] {
  const ownedSet = new Set(ownedFiles);
  return ownedFiles
    .map((file) => program.getSourceFile(file))
    .filter(
      (sourceFile): sourceFile is ts.SourceFile =>
        Boolean(sourceFile) &&
        !sourceFile!.isDeclarationFile &&
        ownedSet.has(path.resolve(sourceFile!.fileName))
    );
}

export interface ProjectFileRecordDeps {
  config: ReturnType<typeof resolveProject>["config"];
  packageEntrypoints: string[];
  files: Map<string, FileRecord>;
  modules: Set<string>;
}

export function addProjectFileRecords(
  sourceFiles: ts.SourceFile[],
  relOf: (sourceFile: ts.SourceFile) => string,
  deps: ProjectFileRecordDeps
): void {
  const { config, packageEntrypoints, files, modules } = deps;
  for (const sourceFile of sourceFiles) {
    const relative = relOf(sourceFile);
    const moduleName = deriveModuleName(relative);
    const isTest = TEST_FILE_RE.test(relative);
    const generated = isGeneratedSource(sourceFile);
    const entrypoint = isEntrypointFile(relative, config, packageEntrypoints);
    const loc = countLines(sourceFile.text);
    modules.add(moduleName);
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
}
