import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  extractDoc,
  hasNodeModifier,
  isDefaultExportNode,
  isExportedNode,
} from "../src/util/source.js";

function parse(source: string): ts.SourceFile {
  return ts.createSourceFile("fixture.ts", source, ts.ScriptTarget.Latest, true);
}

describe("extractDoc", () => {
  it("returns the JSDoc block attached to the declaration, not a file header", () => {
    const sourceFile = parse(
      [
        "/** @fileoverview Header */",
        "/** Real doc",
        " * second line",
        " */",
        "export function foo(): void {}",
      ].join("\n")
    );
    const declaration = sourceFile.statements[0]!;
    expect(extractDoc(declaration, sourceFile)).toBe("Real doc\nsecond line");
  });

  it("ignores non-JSDoc comments and returns empty when no JSDoc is attached", () => {
    const sourceFile = parse(
      ["/* file header */", "// line comment", "export const value = 1;"].join("\n")
    );
    expect(extractDoc(sourceFile.statements[0]!, sourceFile)).toBe("");
  });

  it("picks the last JSDoc block when multiple blocks lead a declaration", () => {
    const sourceFile = parse(
      ["/** first */", "/** second */", "export default function Page() {}"].join("\n")
    );
    expect(extractDoc(sourceFile.statements[0]!, sourceFile)).toBe("second");
  });
});

describe("hasNodeModifier", () => {
  it("detects export and default modifiers on declarations and exported variables", () => {
    const sourceFile = parse(
      [
        "export function exported() {}",
        "export default function defaulted() {}",
        "export const variable = 1;",
        "const local = 2;",
      ].join("\n")
    );
    const [exported, defaulted, variableDeclaration, localDeclaration] = sourceFile.statements;
    const variableNode = (variableDeclaration as ts.VariableStatement).declarationList.declarations[0]!;
    const localNode = (localDeclaration as ts.VariableStatement).declarationList.declarations[0]!;

    expect(isExportedNode(exported!)).toBe(true);
    expect(hasNodeModifier(exported!, ts.SyntaxKind.ExportKeyword)).toBe(true);
    expect(isDefaultExportNode(exported!)).toBe(false);
    expect(isDefaultExportNode(defaulted!)).toBe(true);
    expect(hasNodeModifier(defaulted!, ts.SyntaxKind.ExportKeyword)).toBe(true);
    expect(isExportedNode(variableNode)).toBe(true);
    expect(hasNodeModifier(variableNode, ts.SyntaxKind.ExportKeyword)).toBe(true);
    expect(isExportedNode(localNode)).toBe(false);
    expect(isDefaultExportNode(variableNode)).toBe(false);
  });
});
