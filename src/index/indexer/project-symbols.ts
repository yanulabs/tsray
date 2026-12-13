import ts from "typescript";
import { computeDirectHashes, normalizeNodeText } from "../hasher.js";
import type { FileRecord, SymbolKind, SymbolRecord } from "../types.js";
import type { resolveProject } from "../../util/paths.js";
import {
  canonicalizeTypeText,
  deriveModuleName,
  isEntrypointFile,
} from "../../util/paths.js";
import {
  computeComplexity,
  extractDoc,
  getFileDirective,
  isGeneratedSource,
  truncate,
} from "../../util/source.js";
import { declarationKey, isNodeWithBody } from "./symbol-utils.js";

const MAX_RUNTIME_PREVIEW = 4000;

export interface SymbolRegistrarDeps {
  root: string;
  config: ReturnType<typeof resolveProject>["config"];
  packageEntrypoints: string[];
  symbols: Map<string, SymbolRecord>;
  files: Map<string, FileRecord>;
  declarationIds: Map<string, string>;
  symbolBody: Map<string, boolean>;
  declToId: Map<ts.Node, string>;
  relOf(sourceFile: ts.SourceFile): string;
  isTestFile(sourceFile: ts.SourceFile): boolean;
}

/**
 * Registers indexed symbols into the accumulator maps, applying overload
 * aggregation, signature canonicalization, and direct-hash computation.
 * Extracted from `indexProject` without behavior change.
 */
export class SymbolRegistrar {
  private readonly overloadSignatures = new Map<string, string[]>();

  constructor(private readonly deps: SymbolRegistrarDeps) {}

  register(
    sourceFile: ts.SourceFile,
    node: ts.Node,
    name: string,
    kind: SymbolKind,
    container: string | null,
    exported: boolean,
    defaultExport: boolean,
    propsType: string | null,
    signature: string,
    members = 0,
    parentId: string | null = null,
    hashSignature = signature
  ): string {
    const { deps } = this;
    const relative = deps.relOf(sourceFile);
    const id = container
      ? `sym:${relative}:${container}#${name}`
      : `sym:${relative}#${name}`;
    const existing = deps.symbols.get(id);
    const hasBody = isNodeWithBody(node);

    if (
      !hasBody &&
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))
    ) {
      const list = this.overloadSignatures.get(id) ?? [];
      const overloadSig = canonicalizeTypeText(signature, deps.root);
      if (!list.includes(overloadSig)) list.push(overloadSig);
      this.overloadSignatures.set(id, list);
    }

    const combinedOverloads = this.overloadSignatures.get(id);
    const effectiveSignature =
      hasBody && combinedOverloads && combinedOverloads.length > 0
        ? combinedOverloads.join(" | ")
        : signature;
    const effectiveHashSignature =
      hasBody && combinedOverloads && combinedOverloads.length > 0
        ? combinedOverloads.join(" | ")
        : hashSignature;

    const stableSignature = canonicalizeTypeText(effectiveSignature, deps.root);
    const stablePropsType = propsType === null ? null : canonicalizeTypeText(propsType, deps.root);
    const stableHashSignature = canonicalizeTypeText(effectiveHashSignature, deps.root);
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
    const directive = getFileDirective(sourceFile);
    const normalized = normalizeNodeText(node, sourceFile);
    const { sigHash, selfHash } = computeDirectHashes(stableHashSignature, normalized, directive);

    if (existing && !hasBody && deps.symbolBody.get(id) === true) {
      deps.declToId.set(node, id);
      deps.declarationIds.set(declarationKey(node, deps.root), id);
      if (exported) {
        existing.exported = true;
        if (deps.files.get(relative)?.isEntrypoint) existing.isEntrypoint = true;
      }
      if (defaultExport) existing.defaultExport = true;
      return id;
    }

    const record: SymbolRecord = {
      id,
      name,
      kind,
      module: deriveModuleName(relative),
      file: relative,
      line: start.line + 1,
      endLine: end.line + 1,
      loc: end.line - start.line + 1,
      members,
      parentId,
      exported,
      defaultExport,
      isTest: deps.isTestFile(sourceFile),
      isGenerated: isGeneratedSource(sourceFile),
      isEntrypoint:
        isEntrypointFile(relative, deps.config, deps.packageEntrypoints) && exported,
      directive,
      complexity: ["component", "hook", "function", "method"].includes(kind)
        ? computeComplexity(node)
        : 1,
      propsType: stablePropsType,
      signature: stableSignature,
      doc: extractDoc(node, sourceFile),
      sigHash,
      selfHash,
      depHash: "",
      contentHash: "",
      eligible: !deps.isTestFile(sourceFile) && !isGeneratedSource(sourceFile),
      sourcePreview: truncate(
        sourceFile.text.slice(node.getStart(sourceFile), node.getEnd()),
        MAX_RUNTIME_PREVIEW
      ),
    };
    deps.symbols.set(id, record);
    deps.declToId.set(node, id);
    deps.declarationIds.set(declarationKey(node, deps.root), id);
    deps.symbolBody.set(id, hasBody);
    return id;
  }
}
