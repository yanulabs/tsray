import * as csstree from "css-tree";
import { normalizePropertyName } from "./property-name.js";
import type { CssDeclarationRecord, CssDiagnostic } from "./types.js";

export function duplicatePropertyDiagnostics(
  declarations: readonly CssDeclarationRecord[],
  file: string,
  selector: string
): CssDiagnostic[] {
  const diagnostics: CssDiagnostic[] = [];
  const seen = new Map<string, string>();
  const reported = new Set<string>();

  for (const declaration of declarations) {
    const property = normalizePropertyName(declaration.property);
    if (property.startsWith("--")) continue;
    const previousValue = seen.get(property);
    if (
      previousValue !== undefined &&
      previousValue === declaration.value &&
      !reported.has(property)
    ) {
      reported.add(property);
      diagnostics.push({
        severity: "warning",
        code: "DUPLICATE_PROPERTY",
        file,
        line: declaration.line,
        symbol: selector,
        message: `Duplicate property '${property}' with the same value within the same rule block.`,
      });
    }
    seen.set(property, declaration.value);
  }
  return diagnostics;
}

const REPLACED_INLINE_SUBJECT_RE =
  /^(?:img|svg|video|canvas|iframe|input|select|textarea|object|embed|audio|picture)(?=$|[.#:[])/i;

function isReplacedInlineSelector(selector: string): boolean {
  const parts = selector.trim().split(/[\s>+~]+/);
  const subject = parts[parts.length - 1] ?? "";
  return REPLACED_INLINE_SUBJECT_RE.test(subject);
}

export function inertDeclarationDiagnostics(
  declarations: readonly CssDeclarationRecord[],
  file: string,
  selector: string | readonly string[]
): CssDiagnostic[] {
  const properties = new Map<string, string>();
  const lines = new Map<string, number>();
  for (const declaration of declarations) {
    const property = normalizePropertyName(declaration.property);
    properties.set(property, declaration.value.trim().toLowerCase());
    lines.set(property, declaration.line);
  }

  const selectors = typeof selector === "string" ? [selector] : selector;
  const diagnostics: CssDiagnostic[] = [];
  const add = (
    property: string,
    message: string,
    symbol: string
  ): void => {
    diagnostics.push({
      severity: "warning",
      code: "INERT_DECLARATION",
      file,
      line: lines.get(property) ?? 1,
      symbol,
      message,
    });
  };

  const display = properties.get("display")?.replace(/\s+/g, " ");
  const displayTokens = display ? display.split(" ") : [];
  const position = properties.get("position");
  const floatValue = properties.get("float");
  const isBlockifiedInline =
    display === "inline" &&
    (position === "absolute" ||
      position === "fixed" ||
      (floatValue !== undefined && floatValue !== "none"));

  // Whether `display: inline` ignores sizing depends on the selector's subject
  // (replaced elements size normally), so keep this check per selector.
  for (const currentSelector of selectors) {
    if (
      display === "inline" &&
      !isBlockifiedInline &&
      !isReplacedInlineSelector(currentSelector)
    ) {
      for (const property of [
        "width",
        "height",
        "min-width",
        "min-height",
        "margin-top",
        "margin-bottom",
      ]) {
        if (properties.has(property)) {
          add(
            property,
            `'${property}' has no effect on 'display: inline'.`,
            currentSelector
          );
        }
      }
    }
  }

  const sharedSymbol = selectors[0];
  if (!sharedSymbol) return diagnostics;

  const isMulticol =
    properties.has("columns") ||
    properties.has("column-count") ||
    properties.has("column-width");
  const isFlexOrGridContainer = displayTokens.some(
    (token) =>
      token === "flex" ||
      token === "grid" ||
      token === "inline-flex" ||
      token === "inline-grid"
  );
  if (
    display &&
    !isFlexOrGridContainer &&
    display !== "contents" &&
    display !== "none"
  ) {
    for (const property of [
      "gap",
      "row-gap",
      "column-gap",
      "justify-content",
      "align-items",
    ]) {
      if (isMulticol && (property === "column-gap" || property === "gap")) {
        continue;
      }
      if (properties.has(property)) {
        add(
          property,
          `'${property}' requires a flex or grid container (found 'display: ${display}').`,
          sharedSymbol
        );
      }
    }
  }

  if (position === "static") {
    for (const property of ["top", "right", "bottom", "left", "inset"]) {
      if (properties.has(property)) {
        add(
          property,
          `'${property}' is ignored when 'position: static'.`,
          sharedSymbol
        );
      }
    }
  }

  return diagnostics;
}

export function invalidValueDiagnostics(
  declarations: readonly CssDeclarationRecord[],
  file: string,
  selector: string
): CssDiagnostic[] {
  const diagnostics: CssDiagnostic[] = [];

  for (const declaration of declarations) {
    const property = normalizePropertyName(declaration.property);
    if (property.startsWith("--") || property.startsWith("-") || property.startsWith("_")) {
      continue;
    }
    const value = declaration.value;
    if (!value) continue;
    if (/\b(?:var|env|attr)\s*\(/i.test(value)) continue;

    let valueAst: csstree.CssNode;
    try {
      valueAst = csstree.parse(value, { context: "value" });
    } catch (error) {
      diagnostics.push({
        severity: "error",
        code: "CSS_SYNTAX_OR_VALUE_ERROR",
        file,
        line: declaration.line,
        symbol: selector,
        message: `Invalid value for '${declaration.property}': ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      continue;
    }

    // css-tree's property grammar can lag newer functions and layout keywords.
    // Skip those values instead of emitting false positives; lightningcss still
    // validates the stylesheet's syntax and at-rules above.
    if (value.includes("(")) continue;
    if (property === "display" && /^(?:masonry|grid-lanes)$/i.test(value)) continue;

    try {
      const match = csstree.lexer.matchProperty(property, valueAst);
      if (!match.error || match.error.name === "SyntaxReferenceError") continue;
      const reason =
        match.error.message.split("\n")[0] ?? "value does not match the property grammar";
      diagnostics.push({
        severity: "error",
        code: "CSS_SYNTAX_OR_VALUE_ERROR",
        file,
        line: declaration.line,
        symbol: selector,
        message: `Invalid value for '${declaration.property}': ${reason}`,
      });
    } catch {
      // The lexer can reject newer syntax it does not know yet. Unknown
      // properties and unsupported value grammars are intentionally ignored.
    }
  }

  return diagnostics;
}
