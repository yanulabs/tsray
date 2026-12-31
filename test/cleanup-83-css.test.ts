import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as csstree from "css-tree";
import type { Selector } from "css-tree";
import { describe, expect, it } from "vitest";
import { analyzeCss } from "../src/css/analyzer.js";
import { selectorNodes } from "../src/css/analysis/helpers.js";
import { resolveCssImpact } from "../src/css/queries.js";
import {
  isCssSpecifier,
  isPreprocessorSpecifier,
  stripQuery,
} from "../src/css/resolver.js";
import { extractClasses } from "../src/css/selectors.js";

function analyzeCssFiles(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-cleanup-83-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const absolute = path.join(root, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    }
    return analyzeCss({
      root,
      projects: [],
      extraCssFiles: Object.keys(files),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function parseSelector(text: string): Selector {
  const node = csstree.parse(text, { context: "selector" });
  if (node.type !== "Selector") throw new Error(`expected selector for ${text}`);
  return node;
}

describe("#83 CSS cleanup behavior", () => {
  it("shares query stripping across specifier checks and @import resolution", () => {
    expect(stripQuery("./theme.css?inline#hash")).toBe("./theme.css");
    expect(isCssSpecifier("./theme.css?inline")).toBe(true);
    expect(isPreprocessorSpecifier("./theme.scss?raw")).toBe(true);

    const analysis = analyzeCssFiles({
      "styles/importer.css": `@import "./dep.css?inline";\n.importer { color: red; }\n`,
      "styles/dep.css": `.dep { color: blue; }\n`,
    });
    expect(analysis.files).toContain("styles/dep.css");
    expect(analysis.rules.some((rule) => rule.selector === ".dep")).toBe(true);
  });

  it("extracts class bindings directly from selector ASTs", () => {
    const cases: Array<{
      text: string;
      inModule: boolean;
      expected: Array<{ name: string; isGlobal: boolean }>;
    }> = [
      {
        text: ":global(.external) .root",
        inModule: true,
        expected: [
          { name: "external", isGlobal: true },
          { name: "root", isGlobal: false },
        ],
      },
      {
        text: ":global(.a, .b) .root",
        inModule: true,
        expected: [
          { name: "a", isGlobal: true },
          { name: "b", isGlobal: true },
          { name: "root", isGlobal: false },
        ],
      },
      {
        text: ".a:global .b",
        inModule: true,
        expected: [
          { name: "a", isGlobal: false },
          { name: "b", isGlobal: true },
        ],
      },
      {
        text: ".root:local(.scoped)",
        inModule: true,
        expected: [
          { name: "root", isGlobal: false },
          { name: "scoped", isGlobal: false },
        ],
      },
      {
        text: ":global(.dup) :global(.dup) .local",
        inModule: true,
        expected: [
          { name: "dup", isGlobal: true },
          { name: "local", isGlobal: false },
        ],
      },
      {
        text: ":local(.x) .y",
        inModule: false,
        expected: [
          { name: "x", isGlobal: true },
          { name: "y", isGlobal: true },
        ],
      },
    ];
    for (const entry of cases) {
      expect(extractClasses(parseSelector(entry.text), entry.inModule)).toEqual(
        entry.expected
      );
    }
  });

  it("reads selector preludes from AST without regenerating and reparsing", () => {
    const parseOptions = {
      positions: true,
      parseAtrulePrelude: true,
      parseRulePrelude: true,
      parseValue: false,
      parseCustomProperty: false,
    };
    const ruleAst = csstree.parse(".a /* comment */ .b, .c { color: red }", parseOptions);
    if (ruleAst.type !== "StyleSheet") throw new Error("expected stylesheet");
    const rule = ruleAst.children.first;
    expect(rule?.type).toBe("Rule");
    if (!rule || rule.type !== "Rule") throw new Error("expected rule");
    expect(selectorNodes(rule.prelude)).toEqual([".a .b", ".c"]);

    const nestAst = csstree.parse("@nest &:hover, .x { color: red }", parseOptions);
    if (nestAst.type !== "StyleSheet") throw new Error("expected stylesheet");
    const nest = nestAst.children.first;
    expect(nest?.type).toBe("Atrule");
    if (!nest || nest.type !== "Atrule") throw new Error("expected atrule");
    expect(selectorNodes(nest.prelude)).toEqual(["&:hover", ".x"]);

    const rawAst = csstree.parse(".a, .b { color: red }", {
      ...parseOptions,
      parseRulePrelude: false,
    });
    if (rawAst.type !== "StyleSheet") throw new Error("expected stylesheet");
    const rawRule = rawAst.children.first;
    if (!rawRule || rawRule.type !== "Rule") throw new Error("expected raw rule");
    expect(rawRule.prelude?.type).toBe("Raw");
    expect(selectorNodes(rawRule.prelude)).toEqual([".a", ".b"]);
    expect(selectorNodes(null)).toEqual([]);
  });

  it("skips Tailwind at-rules through the shared rule set while collecting @theme", () => {
    const analysis = analyzeCssFiles({
      "styles/tailwind.css": `@tailwind utilities;
@theme {
  --brand: red;
  --brand-soft: var(--brand);
}
@utility flex {
  .unexpected-utility { color: red; }
}
@variant dark {
  .unexpected-variant { color: blue; }
}
@apply mb-4;
@custom-variant dark (&:where(.dark, .dark *));
@source "./src";
`,
    });
    expect(
      analysis.rules.some((rule) => rule.selector === ".unexpected-utility")
    ).toBe(false);
    expect(
      analysis.rules.some((rule) => rule.selector === ".unexpected-variant")
    ).toBe(false);
    expect(analysis.variables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "--brand",
          selector: "@theme",
          isDefinition: true,
        }),
        expect.objectContaining({
          name: "--brand",
          selector: "@theme",
          isDefinition: false,
          inVarDefinition: "--brand-soft",
        }),
      ])
    );
  });

  it("records var() references across theme and declaration paths", () => {
    const analysis = analyzeCssFiles({
      "styles/vars.css": `:root {
  --a: 1px;
  --b: var(--a);
  color: var(--a, var(--b));
}
`,
    });
    const refs = analysis.variables.filter((variable) => !variable.isDefinition);
    expect(refs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "--a",
          selector: ":root",
          inVarDefinition: "--b",
          hasFallback: false,
        }),
        expect.objectContaining({
          name: "--a",
          selector: ":root",
          inVarDefinition: null,
          hasFallback: true,
        }),
        expect.objectContaining({
          name: "--b",
          selector: ":root",
          inVarDefinition: null,
        }),
      ])
    );
  });

  it("uses one class impact projection for id and class rules", () => {
    const analysis = analyzeCssFiles({
      "styles/impact.module.css": `@layer base {
  @media (min-width: 40rem) {
    #hero, .btn { color: red; }
  }
}
`,
    });
    const idRules = resolveCssImpact(analysis, "#hero").rules!;
    const classRules = resolveCssImpact(analysis, ".btn").rules!;
    expect(idRules).toHaveLength(1);
    expect(classRules).toHaveLength(1);
    expect(idRules[0]).toMatchObject({
      file: "styles/impact.module.css",
      selector: "#hero",
      specificity: [1, 0, 0],
      layer: "base",
      media: "(min-width:40rem)",
      is_module: true,
    });
    expect(classRules[0]).toMatchObject({
      file: "styles/impact.module.css",
      selector: ".btn",
      specificity: [0, 1, 0],
      layer: "base",
      media: "(min-width:40rem)",
      is_module: true,
    });
    expect(Object.keys(idRules[0]!).sort()).toEqual(
      Object.keys(classRules[0]!).sort()
    );
  });
});
