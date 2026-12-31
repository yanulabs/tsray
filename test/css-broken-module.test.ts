import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as CssTree from "css-tree";

vi.mock("css-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof CssTree>();
  return {
    ...actual,
    parse: (source: string, options?: Parameters<typeof actual.parse>[1]) => {
      if (typeof source === "string" && source.includes("__BROKEN_CSS__")) {
        throw Object.assign(new Error("Unexpected input"), { line: 1 });
      }
      return actual.parse(source, options);
    },
  };
});

import { analyzeCss } from "../src/css/analyzer.js";
import { CssAnalysisService } from "../src/css/service.js";
import { TsReactIndexer } from "../src/index/indexer.js";

describe("CSS unparseable module regression", () => {
  it("does not report missing classes when a CSS Module fails parsing", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-css-broken-"));
    try {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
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
      fs.writeFileSync(
        path.join(root, "src/shim.d.ts"),
        `declare namespace JSX { interface IntrinsicElements { div: { className?: string }; } }
declare module "*.module.css" { const s: Record<string, string>; export default s; }
`
      );
      fs.writeFileSync(
        path.join(root, "src/Broken.module.css"),
        `/* __BROKEN_CSS__ */\n.root { color: red; }\n`
      );
      fs.writeFileSync(
        path.join(root, "src/App.tsx"),
        `import styles from "./Broken.module.css";
export function App() {
  return <div className={styles.missing} />;
}
`
      );

      const indexer = new TsReactIndexer(root, { parallel: false });
      const analysis = analyzeCss({
        root: indexer.root,
        projects: indexer.getAnalysisProjects(),
      });

      expect(analysis.skippedFiles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: "src/Broken.module.css",
            reason: "unsupported-syntax",
          }),
        ])
      );
      expect(analysis.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "CSS_SYNTAX_OR_VALUE_ERROR",
            file: "src/Broken.module.css",
          }),
        ])
      );
      expect(
        analysis.diagnostics.some(
          (item) =>
            item.code === "MISSING_CSS_MODULE_CLASS" &&
            item.file === "src/App.tsx"
        )
      ).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("invalidates cached analysis when a skipped broken stylesheet is fixed", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-css-broken-"));
    try {
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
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
      fs.writeFileSync(
        path.join(root, "src/shim.d.ts"),
        `declare namespace JSX { interface IntrinsicElements { div: { className?: string }; } }
declare module "*.module.css" { const s: Record<string, string>; export default s; }
`
      );
      const brokenCss = path.join(root, "src/Broken.module.css");
      fs.writeFileSync(
        brokenCss,
        `/* __BROKEN_CSS__ */\n.root { color: red; }\n`
      );
      fs.writeFileSync(
        path.join(root, "src/App.tsx"),
        `import styles from "./Broken.module.css";
export function App() {
  return <div className={styles.root} />;
}
`
      );

      const indexer = new TsReactIndexer(root, { parallel: false });
      const service = new CssAnalysisService(indexer);

      const broken = service.analyze();
      expect(broken.skippedFiles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: "src/Broken.module.css",
            reason: "unsupported-syntax",
          }),
        ])
      );
      expect(broken.files).not.toContain("src/Broken.module.css");

      fs.writeFileSync(brokenCss, ".root { color: red; }\n");
      const fixed = service.analyze();
      expect(fixed).not.toBe(broken);
      expect(fixed.files).toContain("src/Broken.module.css");
      expect(
        fixed.skippedFiles.some(
          (entry) => entry.file === "src/Broken.module.css"
        )
      ).toBe(false);
      expect(
        fixed.rules.some(
          (rule) =>
            rule.file === "src/Broken.module.css" && rule.selector === ".root"
        )
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
