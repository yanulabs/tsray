import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeCss } from "../src/css/analyzer.js";
import { classNamesMatch } from "../src/css/class-names.js";
import { validateGlobalClasses } from "../src/css/global-classes.js";
import { resolveCascade, resolveCssImpact } from "../src/css/queries.js";
import { resolveCssSpecifier } from "../src/css/resolver.js";
import { specificityOfSelectorText } from "../src/css/selectors.js";
import { CssAnalysisService } from "../src/css/service.js";
import type {
  CssBindingRecord,
  CssRuleRecord,
} from "../src/css/types.js";
import { TsReactIndexer } from "../src/index/indexer.js";

function makeTempProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-css-regression-"));
  const merged: Record<string, string> = {
    "src/react-shim.d.ts": `declare namespace JSX {
  interface Element {}
  interface IntrinsicElements {
    [name: string]: Record<string, unknown>;
  }
}
`,
    "src/css.d.ts": `declare module "*.module.css" {
  export const root: string;
  export const button: string;
  const classes: Record<string, string>;
  export default classes;
}
declare module "*.css";
`,
    ...files,
  };
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "preserve",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  for (const [relative, content] of Object.entries(merged)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return root;
}

function analyzeCssFiles(
  files: Record<string, string>,
  extraCssFiles: string[] = Object.keys(files),
  options: { includeGenerated?: boolean; auditGlobalClasses?: boolean } = {}
) {
  const root = makeTempProject(files);
  try {
    return analyzeCss({
      root,
      projects: [],
      extraCssFiles,
      ...options,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withIndexedProject<T>(
  files: Record<string, string>,
  callback: (
    analysis: ReturnType<typeof analyzeCss>,
    indexer: TsReactIndexer,
    root: string
  ) => T,
  options: { extraCssFiles?: string[]; includeGenerated?: boolean } = {}
): T {
  const root = makeTempProject(files);
  try {
    const indexer = new TsReactIndexer(root, { parallel: false });
    const analysis = analyzeCss({
      root: indexer.root,
      projects: indexer.getAnalysisProjects(),
      ...options,
    });
    return callback(analysis, indexer, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function makeRule(classes: string[]): CssRuleRecord {
  return {
    id: 1,
    file: "src/global.css",
    line: 1,
    selector: `.${classes[0] ?? "class"}`,
    isModule: false,
    specificity: { id: 0, class: 1, type: 0 },
    layer: null,
    layerOrder: null,
    mediaQuery: null,
    conditions: [],
    classes: classes.map((name) => ({ name, isGlobal: true })),
    declarations: [],
    fileOrder: 0,
    sourceOrder: 0,
  };
}

function dynamicBinding(className: string): CssBindingRecord {
  return {
    tsFile: "src/App.tsx",
    line: 1,
    componentName: "App",
    targetCssFile: null,
    className,
    resolutionKind: "dynamic-unresolved",
  };
}

describe("CSS issue #76 regressions", () => {
  it("orders sublayers within their parent layer slot", () => {
    const analysis = analyzeCssFiles({
      "styles.css": `@layer theme, components;
@layer theme {
  @layer tokens {
    .btn { color: red; }
    .inner { color: red; }
    .inner-important { color: red !important; }
  }
  .inner { color: green; }
  .inner-important { color: green !important; }
}
@layer components {
  .btn { color: blue; }
}
`,
    });

    const btn = resolveCascade(analysis, ".btn", "color").color!;
    expect(btn.at(-1)).toMatchObject({
      value: "blue",
      layer: "components",
      winner: true,
    });

    const tokens = analysis.layers.find((layer) => layer.name === "theme.tokens")!;
    const theme = analysis.layers.find((layer) => layer.name === "theme")!;
    const components = analysis.layers.find((layer) => layer.name === "components")!;
    expect(tokens.order).toBeLessThan(theme.order);
    expect(theme.order).toBeLessThan(components.order);

    const inner = resolveCascade(analysis, ".inner", "color").color!;
    expect(inner.at(-1)).toMatchObject({ value: "green", layer: "theme" });
    const innerImportant = resolveCascade(
      analysis,
      ".inner-important",
      "color"
    ).color!;
    expect(innerImportant.at(-1)).toMatchObject({
      value: "red",
      layer: "theme.tokens",
    });
  });

  it("registers leading @layer statements before imported stylesheets", () => {
    const analysis = analyzeCssFiles(
      {
        "styles/importer.css": `@layer reset, base, theme;
@import "./theme.css";
@import "./base.css";
`,
        "styles/theme.css": `@layer theme {
  .order { color: red; }
}
`,
        "styles/base.css": `@layer base {
  .order { color: blue; }
}
`,
      },
      ["styles/importer.css"]
    );

    const order = resolveCascade(analysis, ".order", "color").color!;
    expect(order.at(-1)).toMatchObject({ value: "red", layer: "theme" });

    const reset = analysis.layers.find((layer) => layer.name === "reset")!;
    const base = analysis.layers.find((layer) => layer.name === "base")!;
    const theme = analysis.layers.find((layer) => layer.name === "theme")!;
    expect(reset.order).toBeLessThan(base.order);
    expect(base.order).toBeLessThan(theme.order);
  });

  it("preserves caller order for extra_css_files", () => {
    const root = makeTempProject({
      "src/index.ts": "export {};\n",
      "styles/reset.css": ".x { color: red; }\n",
      "styles/app.css": ".x { color: blue; }\n",
    });
    try {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const service = new CssAnalysisService(indexer);

      const first = service.analyze({
        extraCssFiles: ["styles/reset.css", "styles/app.css"],
      });
      expect(resolveCascade(first, ".x", "color").color?.at(-1)?.value).toBe(
        "blue"
      );

      const reversed = service.analyze({
        extraCssFiles: ["styles/app.css", "styles/reset.css"],
      });
      expect(resolveCascade(reversed, ".x", "color").color?.at(-1)?.value).toBe(
        "red"
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("invalidates cached analysis when an extra/generated CSS file changes", () => {
    const root = makeTempProject({
      "src/index.ts": "export {};\n",
      "dist/generated.css": ".compiled { color: red; }\n",
    });
    try {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const service = new CssAnalysisService(indexer);

      const first = service.analyze({
        extraCssFiles: ["dist/generated.css"],
      });
      expect(first.files).toContain("dist/generated.css");
      expect(
        resolveCascade(first, ".compiled", "color").color?.at(-1)?.value
      ).toBe("red");

      fs.writeFileSync(
        path.join(root, "dist/generated.css"),
        ".compiled { color: blue; }\n"
      );
      const second = service.analyze({
        extraCssFiles: ["dist/generated.css"],
      });
      expect(second).not.toBe(first);
      expect(
        resolveCascade(second, ".compiled", "color").color?.at(-1)?.value
      ).toBe("blue");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("overlays auditGlobalClasses diagnostics without thrashing the base cache", () => {
    const root = makeTempProject({
      "src/global.css": ".used { color: green; }\n.unused { color: gray; }\n",
      "src/App.tsx": `import "./global.css";
export function App() {
  return <div className="used" />;
}
`,
    });
    try {
      const indexer = new TsReactIndexer(root, { parallel: false });
      const service = new CssAnalysisService(indexer);

      const base = service.analyze();
      const audit = service.analyze({ auditGlobalClasses: true });
      expect(
        audit.diagnostics.some(
          (item) =>
            item.code === "POSSIBLY_UNUSED_GLOBAL_CLASS" &&
            item.symbol === ".unused"
        )
      ).toBe(true);
      expect(
        base.diagnostics.some(
          (item) => item.code === "POSSIBLY_UNUSED_GLOBAL_CLASS"
        )
      ).toBe(false);
      expect(service.analyze({ auditGlobalClasses: true })).toBe(audit);
      expect(service.analyze()).toBe(base);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("CSS issue #77 regressions", () => {
  it("extracts static bindings from named CSS Module imports", () => {
    withIndexedProject(
      {
        "src/Button.module.css": ".root { color: red; }\n.button { color: blue; }\n.unused { color: gray; }\n",
        "src/Button.tsx": `import { root, button as btn } from "./Button.module.css";
export function Button() {
  return <button className={root}><span className={btn} /></button>;
}
`,
      },
      (analysis) => {
        expect(analysis.bindings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              componentName: "Button",
              className: "root",
              targetCssFile: "src/Button.module.css",
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "Button",
              className: "button",
              targetCssFile: "src/Button.module.css",
              resolutionKind: "static",
            }),
          ])
        );
        expect(
          analysis.bindings.some(
            (binding) =>
              binding.resolutionKind === "dynamic-unresolved" &&
              binding.componentName === "Button"
          )
        ).toBe(false);
        expect(
          analysis.diagnostics.some(
            (item) =>
              item.code === "MISSING_CSS_MODULE_CLASS" &&
              item.file === "src/Button.tsx"
          )
        ).toBe(false);
        expect(
          analysis.diagnostics.some(
            (item) =>
              item.code === "UNUSED_CSS_MODULE_CLASS" &&
              (item.symbol === ".root" || item.symbol === ".button")
          )
        ).toBe(false);
        expect(
          analysis.diagnostics.some(
            (item) =>
              item.code === "UNUSED_CSS_MODULE_CLASS" &&
              item.symbol === ".unused"
          )
        ).toBe(true);

        const rootImpact = resolveCssImpact(analysis, ".root");
        expect(rootImpact.components).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              component_name: "Button",
              target_css_file: "src/Button.module.css",
            }),
          ])
        );
        const buttonImpact = resolveCssImpact(analysis, ".button");
        expect(buttonImpact.components).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              component_name: "Button",
              target_css_file: "src/Button.module.css",
            }),
          ])
        );
      }
    );
  });

  it("normalizes targetCssFile to repo-relative POSIX paths", () => {
    withIndexedProject(
      {
        "src/Button.module.css": ".root { color: red; }\n",
        "src/Button.tsx": `import styles from "./Button.module.css";
export function Button() {
  return <button className={styles.root} />;
}
`,
      },
      (analysis) => {
        const bindings = analysis.bindings.filter(
          (binding) => binding.targetCssFile !== null
        );
        expect(bindings.length).toBeGreaterThan(0);
        for (const binding of bindings) {
          expect(path.isAbsolute(binding.targetCssFile!)).toBe(false);
          expect(binding.targetCssFile).toBe("src/Button.module.css");
        }
        const impact = resolveCssImpact(analysis, ".root");
        expect(impact.components?.[0]?.target_css_file).toBe(
          "src/Button.module.css"
        );
        expect(impact.rules?.[0]?.file).toBe("src/Button.module.css");
      }
    );
  });

  it("matches cascade subjects outside :not()/:has() and supports complex queries", () => {
    const analysis = analyzeCssFiles({
      "selectors.css": `.active { color: blue; }
.btn:not(.active) { color: gray; }
.btn:has(.active) { color: pink; }
.parent .card { color: green; }
.card { color: orange; }
.sm\\:hidden { color: red; }
`,
    });

    const active = resolveCascade(analysis, ".active", "color").color!;
    expect(active.map((entry) => entry.selector)).toEqual([".active"]);
    expect(active.at(-1)).toMatchObject({ value: "blue", winner: true });

    const complex = resolveCascade(
      analysis,
      ".parent .card",
      "color"
    ).color!;
    expect(complex.map((entry) => entry.selector)).toEqual([".parent .card"]);
    expect(complex.at(-1)).toMatchObject({ value: "green", winner: true });

    expect(resolveCascade(analysis, ".sm")).toEqual({});
    const escaped = resolveCascade(analysis, ".sm\\:hidden", "color").color!;
    expect(escaped.map((entry) => entry.selector)).toEqual([".sm\\:hidden"]);
    expect(escaped.at(-1)).toMatchObject({ value: "red", winner: true });
  });

  it("computes specificity for non-selector functional pseudo-elements", () => {
    expect(specificityOfSelectorText("::part(btn)")).toEqual({
      id: 0,
      class: 0,
      type: 1,
    });
    expect(specificityOfSelectorText("::view-transition-old(root)")).toEqual({
      id: 0,
      class: 0,
      type: 1,
    });
    expect(specificityOfSelectorText("::slotted(.a)")).toEqual({
      id: 0,
      class: 1,
      type: 1,
    });
  });

  it("parses unquoted url() and bare relative @import rules", () => {
    const analysis = analyzeCssFiles(
      {
        "styles/importer.css": `@import url(./from-url.css);
@import "bare.css";
.from-importer { color: green; }
`,
        "styles/from-url.css": ".from-url { color: red; }\n",
        "styles/bare.css": ".from-bare { color: blue; }\n",
      },
      ["styles/importer.css"]
    );

    expect(analysis.files).toEqual(
      expect.arrayContaining([
        "styles/importer.css",
        "styles/from-url.css",
        "styles/bare.css",
      ])
    );
    expect(analysis.rules.some((rule) => rule.selector === ".from-url")).toBe(
      true
    );
    expect(analysis.rules.some((rule) => rule.selector === ".from-bare")).toBe(
      true
    );
  });

  it("does not resolve bare specifiers from tsconfig dir without baseUrl and respects paths target order", () => {
    const root = makeTempProject({
      "reset.css": ".reset { color: red; }\n",
      "src/A.module.css": ".a { color: red; }\n",
      "generated/A.module.css": ".a { color: blue; }\n",
    });
    try {
      const tsconfigPath = path.join(root, "tsconfig.json");
      const containingFile = path.join(root, "src/App.tsx");
      const baseProject = {
        tsconfigPath,
        compilerOptions: {},
        rootNames: [],
        ownedFiles: [],
      };

      expect(
        resolveCssSpecifier("reset.css", containingFile, baseProject)
      ).toBeNull();

      const withBaseUrl = {
        ...baseProject,
        compilerOptions: { baseUrl: root },
      };
      expect(
        resolveCssSpecifier("reset.css", containingFile, withBaseUrl)
      ).toBe(fs.realpathSync(path.join(root, "reset.css")));

      const firstTargetWins = {
        ...baseProject,
        compilerOptions: {
          paths: { "@/*": ["src/*", "generated/*"] },
        },
      };
      expect(
        resolveCssSpecifier("@/A.module.css", containingFile, firstTargetWins)
      ).toBe(fs.realpathSync(path.join(root, "src/A.module.css")));

      const secondTargetWins = {
        ...baseProject,
        compilerOptions: {
          paths: { "@/*": ["generated/*", "src/*"] },
        },
      };
      expect(
        resolveCssSpecifier("@/A.module.css", containingFile, secondTargetWins)
      ).toBe(fs.realpathSync(path.join(root, "generated/A.module.css")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("matches wildcard global-class patterns without overlap or skipped segments", () => {
    const diagnostics = validateGlobalClasses({
      rules: [
        makeRule(["a"]),
        makeRule(["aa"]),
        makeRule(["card-footer"]),
        makeRule(["card-footer-variant-1"]),
      ],
      bindings: [dynamicBinding("a*a"), dynamicBinding("card-*-variant-*")],
    });
    const symbols = diagnostics.map((item) => item.symbol);
    expect(symbols).toContain(".a");
    expect(symbols).not.toContain(".aa");
    expect(symbols).toContain(".card-footer");
    expect(symbols).not.toContain(".card-footer-variant-1");
  });

  it("extracts concat arguments, typed element access, await import, and wrapped classNames objects", () => {
    withIndexedProject(
      {
        "src/Variants.module.css": ".a { color: red; }\n.b { color: blue; }\n.root { color: green; }\n",
        "src/Lazy.module.css": ".root { color: purple; }\n",
        "src/App.tsx": `import styles from "./Variants.module.css";
const SIZES = { sm: "p-2", lg: "p-4" } as const;
export function Concat() {
  return <div className={styles.a.concat(styles.b)} />;
}
export function Sizes({ size }: { size: "sm" | "lg" }) {
  return <div className={SIZES[size]} />;
}
export async function Lazy() {
  const lazyStyles = await import("./Lazy.module.css");
  return <div className={lazyStyles.root} />;
}
export function NamedObject() {
  return <div classNames={{ root: styles.root } as const} />;
}
`,
      },
      (analysis) => {
        expect(analysis.bindings).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              componentName: "Concat",
              className: "a",
              targetCssFile: "src/Variants.module.css",
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "Concat",
              className: "b",
              targetCssFile: "src/Variants.module.css",
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "Sizes",
              className: "p-2",
              targetCssFile: null,
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "Sizes",
              className: "p-4",
              targetCssFile: null,
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "Lazy",
              className: "root",
              targetCssFile: "src/Lazy.module.css",
              resolutionKind: "static",
            }),
            expect.objectContaining({
              componentName: "NamedObject",
              className: "root",
              targetCssFile: "src/Variants.module.css",
              resolutionKind: "static",
            }),
          ])
        );
      }
    );
  });

  it("normalizes standard property names and avoids inert declaration false positives", () => {
    const analysis = analyzeCssFiles({
      "layout.css": `.upper { COLOR: red; }
.bad { COLOR: notacolor; }
.dup { COLOR: red; color: red; }
.two { display: block flex; gap: 1rem; justify-content: center; }
.abs { display: inline; position: absolute; width: 10px; }
.fixed { display: inline; position: fixed; height: 10px; }
.floated { display: inline; float: left; min-width: 10px; }
.still { display: inline; width: 10px; }
img.replaced, .plain { display: inline; width: 10px; }
.plain2, img.other { display: inline; width: 10px; }
img.a, svg.b { display: inline; width: 10px; }
`,
    });

    const upper = analysis.rules.find((rule) => rule.selector === ".upper")!;
    expect(upper.declarations[0]?.property).toBe("color");
    expect(
      resolveCascade(analysis, ".upper", "COLOR").color?.at(-1)?.value
    ).toBe("red");
    expect(
      analysis.diagnostics.some(
        (item) =>
          item.code === "CSS_SYNTAX_OR_VALUE_ERROR" &&
          item.symbol === ".bad" &&
          item.message.includes("'color'")
      )
    ).toBe(true);
    expect(
      analysis.diagnostics.some(
        (item) =>
          item.code === "DUPLICATE_PROPERTY" &&
          item.symbol === ".dup" &&
          item.message.includes("'color'")
      )
    ).toBe(true);

    const inert = analysis.diagnostics.filter(
      (item) => item.code === "INERT_DECLARATION"
    );
    const symbols = inert.map((item) => item.symbol);
    expect(symbols).toContain(".still");
    expect(symbols).toContain(".plain");
    expect(symbols).toContain(".plain2");
    for (const clean of [
      ".two",
      ".abs",
      ".fixed",
      ".floated",
      "img.replaced",
      "img.other",
      "img.a",
      "svg.b",
    ]) {
      expect(symbols).not.toContain(clean);
    }
  });

  it("stores @property initial-value and lowers transformed kebab letters", () => {
    const analysis = analyzeCssFiles({
      "tokens.css": `@property --brand {
  syntax: "<color>";
  inherits: false;
  initial-value: #06c;
}
.uses { color: var(--brand); }
`,
    });
    const propertyRecord = analysis.variables.find(
      (variable) => variable.selector === "@property" && variable.name === "--brand"
    );
    expect(propertyRecord?.value).toBe("#06c");
    expect(
      resolveCssImpact(analysis, "--brand").definitions?.[0]?.value
    ).toBe("#06c");
    expect(classNamesMatch("btnPrimary", "btn-primary")).toBe(true);
  });
});

describe("CSS PR #93 regressions", () => {
  it("resolves cascade queries through :global() and :local() selector arguments", () => {
    const analysis = analyzeCssFiles({
      "selectors.css": `:global(.card) { color: red; }
:local(.card) { color: blue; }
.a :global(.card) { background: white; }
`,
    });

    const cardColor = resolveCascade(analysis, ".card", "color").color!;
    expect(cardColor.map((entry) => entry.selector)).toEqual([
      ":global(.card)",
      ":local(.card)",
    ]);
    expect(cardColor.at(-1)).toMatchObject({ value: "blue", winner: true });

    const cardBackground = resolveCascade(
      analysis,
      ".card",
      "background"
    ).background!;
    expect(cardBackground.map((entry) => entry.selector)).toEqual([
      ".a :global(.card)",
    ]);
    expect(cardBackground.at(-1)).toMatchObject({
      value: "white",
      winner: true,
    });

    const complex = resolveCascade(
      analysis,
      ".a .card",
      "background"
    ).background!;
    expect(complex.map((entry) => entry.selector)).toEqual([
      ".a :global(.card)",
    ]);
  });

  it("emits selector-independent inert declaration warnings once for selector lists", () => {
    const analysis = analyzeCssFiles({
      "layout.css": `.a, .b, .c { display: block; gap: 8px; }
.x, .y { display: block; position: static; top: 1px; }
.plain, img.replaced { display: inline; width: 10px; }
`,
    });

    const inert = analysis.diagnostics.filter(
      (item) => item.code === "INERT_DECLARATION"
    );
    const gapWarnings = inert.filter((item) => item.message.includes("'gap'"));
    expect(gapWarnings).toHaveLength(1);
    expect(gapWarnings[0]?.symbol).toBe(".a");

    const topWarnings = inert.filter((item) => item.message.includes("'top'"));
    expect(topWarnings).toHaveLength(1);
    expect(topWarnings[0]?.symbol).toBe(".x");

    const widthWarnings = inert.filter((item) =>
      item.message.includes("'width'")
    );
    expect(widthWarnings.map((item) => item.symbol)).toEqual([".plain"]);
  });

  it("applies absolute file filters consistently across rules, variables, and bindings", () => {
    withIndexedProject(
      {
        "src/A.module.css": `:root { --brand: red; }
.root { color: red; }
#hero { color: pink; }
`,
        "src/B.module.css": `:root { --brand: blue; }
.root { color: blue; }
#hero { color: purple; }
`,
        "src/App.tsx": `import a from "./A.module.css";
import b from "./B.module.css";
export function App() {
  return <div className={a.root}><span className={b.root} /></div>;
}
`,
      },
      (analysis) => {
        const absoluteA = path.join(analysis.root, "src/A.module.css");

        const classImpact = resolveCssImpact(analysis, ".root", absoluteA);
        expect(classImpact.rules).toHaveLength(1);
        expect(classImpact.rules?.[0]?.file).toBe("src/A.module.css");
        expect(classImpact.components).toHaveLength(1);
        expect(classImpact.components?.[0]?.target_css_file).toBe(
          "src/A.module.css"
        );

        const idImpact = resolveCssImpact(analysis, "#hero", absoluteA);
        expect(idImpact.rules).toHaveLength(1);
        expect(idImpact.rules?.[0]?.file).toBe("src/A.module.css");

        const variableImpact = resolveCssImpact(analysis, "--brand", absoluteA);
        expect(variableImpact.definitions).toHaveLength(1);
        expect(variableImpact.definitions?.[0]?.file).toBe("src/A.module.css");

        const cascade = resolveCascade(analysis, ".root", "color", absoluteA);
        expect(cascade.color).toHaveLength(1);
        expect(cascade.color?.[0]?.file).toBe("src/A.module.css");
        expect(cascade.color?.[0]?.value).toBe("red");
      }
    );
  });
});

describe("CSS issue #80 item 7 regressions", () => {
  it("reports conditional and unconditional cascade winners separately", () => {
    const analysis = analyzeCssFiles({
      "conditional.css": `.card { color: black; }
@media (min-width: 40rem) {
  .card { color: red; }
}
@supports (display: grid) {
  .card { color: green; }
}
`,
    });
    const entries = resolveCascade(analysis, ".card", "color").color!;
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.winner)).toMatchObject({
      value: "green",
      conditional: true,
      winner: true,
      unconditional_winner: false,
    });
    expect(
      entries.find((entry) => entry.unconditional_winner)
    ).toMatchObject({
      value: "black",
      conditional: false,
      winner: false,
      unconditional_winner: true,
    });
    expect(
      entries.filter((entry) => !entry.unconditional_winner).every(
        (entry) => entry.conditional
      )
    ).toBe(true);
  });

  it("includes global bindings when css_impact is scoped to a plain stylesheet", () => {
    withIndexedProject(
      {
        "src/global.css": ".global { color: red; }\n",
        "src/App.tsx": `import "./global.css";
export function App() {
  return <div className="global" />;
}
`,
      },
      (analysis) => {
        const impact = resolveCssImpact(analysis, ".global", "src/global.css");
        expect(impact.rules).toHaveLength(1);
        expect(impact.components).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              component_name: "App",
              target_css_file: null,
              resolution_kind: "static",
            }),
          ])
        );
      }
    );
  });
});
