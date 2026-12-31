import ts from "typescript";
import { describe, expect, it } from "vitest";
import { extractDoc } from "../src/util/source.js";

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
