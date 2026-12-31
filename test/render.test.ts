import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { DualCacheStore } from "../src/cache/store.js";
import {
  buildReportPayload,
  exportDot,
  exportHtml,
  exportJson,
  exportMarkdown,
  exportMermaid,
} from "../src/render/exporters.js";
import type { IndexSnapshot } from "../src/index/types.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
let cached:
  | { snapshot: IndexSnapshot; store: DualCacheStore }
  | null = null;

function report(): { snapshot: IndexSnapshot; store: DualCacheStore } {
  if (!cached) {
    const indexer = new TsReactIndexer(fixture);
    const snapshot = indexer.buildIndex({ fullDiagnostics: true });
    const store = new DualCacheStore(snapshot.root, snapshot.projectId, { overrideDb: ":memory:" });
    store.syncWorking(snapshot);
    cached = { snapshot, store };
  }
  return cached;
}

afterAll(() => {
  cached?.store.close();
});

describe("report exporters", () => {
  it("builds a JSON-safe report payload", () => {
    const { snapshot, store } = report();
    const payload = buildReportPayload(snapshot, store);
    const parsed = JSON.parse(JSON.stringify(payload)) as typeof payload;
    expect(parsed.project).toBe("fixture-react-app");
    expect(parsed.metrics.symbols).toBe(snapshot.symbols.size);
    expect(parsed.metrics.components).toBe(4);
    expect(parsed.metrics.hooks).toBe(1);
    expect(parsed.modules.map((module) => module.id).sort()).toEqual(["components", "root"]);
    expect(parsed.symbols.find((symbol) => symbol.name === "App")?.entrypoint).toBe(true);
    expect(parsed.graphs.modules.nodes.length).toBe(2);
    expect(parsed.graphs.modules.edges.some((edge) => edge.from === "root" && edge.to === "components")).toBe(true);
    expect(parsed.interfaces.length).toBeGreaterThan(0);
  });

  it("exports markdown, JSON, DOT, and Mermaid", () => {
    const { snapshot, store } = report();
    const markdown = exportMarkdown(snapshot, store);
    expect(markdown).toContain("# Architecture Report: fixture-react-app");
    expect(markdown).toContain("## Modules");
    expect(markdown).toContain("`components`");

    const json = JSON.parse(exportJson(snapshot, store)) as { project: string };
    expect(json.project).toBe("fixture-react-app");

    const dot = exportDot(snapshot, { scope: "module" });
    expect(dot).toContain("digraph tsray");
    expect(dot).toContain('"root" -> "components"');

    const app = [...snapshot.symbols.values()].find((symbol) => symbol.name === "App")!;
    const symbolDot = exportDot(snapshot, { scope: "symbol", root: app.id, depth: 2 });
    expect(symbolDot).toContain("digraph tsray");
    expect(symbolDot).toContain("Button");

    const mermaid = exportMermaid(snapshot, { scope: "module" });
    expect(mermaid).toContain("flowchart LR");
    expect(mermaid).toContain("root");

    const symbolMermaid = exportMermaid(snapshot, { scope: "symbol", root: app.id, depth: 2 });
    expect(symbolMermaid).toContain("Button");
    expect(symbolMermaid).toContain("renders");
  });

  it("injects the payload into the single-file HTML report", () => {
    const { snapshot, store } = report();
    const html = exportHtml(snapshot, store);
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('id="tsray-data"');
    expect(html).toContain('data-tsray-live="false"');
    expect(html).toContain('id="tsray-licenses"');
    expect(html).toContain("Eclipse Public License - v 2.0");
    expect(html).toContain("fixture-react-app");
    expect(html).not.toContain(">__TSRAY_REPORT_DATA__</script>");
    expect(html).not.toContain("__TSRAY_LIVE__");
    const dataScript = /<script id="tsray-data"[^>]*>([\s\S]*?)<\/script>/.exec(html);
    expect(dataScript).not.toBeNull();
    const embedded = JSON.parse(dataScript![1]!) as { project: string };
    expect(embedded.project).toBe("fixture-react-app");

    const live = exportHtml(snapshot, store, { live: true });
    expect(live).toContain('data-tsray-live="true"');
  });

  it("keeps script-breaking payload text escaped", () => {
    const { snapshot, store } = report();
    const target = [...snapshot.symbols.values()].find((symbol) => symbol.name === "Button")!;
    target.doc = "closes </script> safely";
    const html = exportHtml(snapshot, store);
    expect(html).toContain("closes \\u003c/script> safely");
  });

  it("builds coverage and symbol-kind counts in one resolution pass", () => {
    const { snapshot, store } = report();
    const coverage = store.getCoverage(snapshot);
    const resolveSpy = vi.spyOn(store, "resolveSummary");
    const coverageSpy = vi.spyOn(store, "getCoverage");
    try {
      const payload = buildReportPayload(snapshot, store);
      expect(coverageSpy).not.toHaveBeenCalled();
      expect(resolveSpy).toHaveBeenCalledTimes(snapshot.symbols.size);
      expect(payload.coverage).toEqual({
        eligible: coverage.eligible,
        synced: coverage.synced,
        soft_stale: coverage.soft_stale,
        hard_stale: coverage.hard_stale,
        missing: coverage.missing,
        not_eligible: coverage.not_eligible,
        percent: coverage.percent,
      });
      expect(payload.metrics.components).toBe(4);
      expect(payload.metrics.hooks).toBe(1);
      expect(payload.metrics.contexts).toBe(1);
    } finally {
      resolveSpy.mockRestore();
      coverageSpy.mockRestore();
    }
  });

  it("shares in/out direction handling between DOT and Mermaid dependency exports", () => {
    const { snapshot } = report();
    const mermaidOut = exportMermaid(snapshot, { scope: "module", root: "root", direction: "out" });
    expect(mermaidOut).toContain('["root"]');
    expect(mermaidOut).toContain('["components"]');
    expect(mermaidOut).toContain("-->|");

    const mermaidIn = exportMermaid(snapshot, { scope: "module", root: "root", direction: "in" });
    expect(mermaidIn).toContain('["root"]');
    expect(mermaidIn).not.toContain('["components"]');
    expect(mermaidIn).not.toContain("-->|");

    const dotIn = exportDot(snapshot, { scope: "module", root: "root", direction: "in" });
    expect(dotIn).toContain('"root"');
    expect(dotIn).not.toContain('"components"');

    const componentsOut = exportMermaid(snapshot, {
      scope: "module",
      root: "components",
      direction: "out",
    });
    expect(componentsOut).toContain('["components"]');
    expect(componentsOut).not.toContain('["root"]');

    expect(exportMermaid(snapshot, { scope: "module", root: "root", direction: "callers" })).toBe(mermaidIn);
    expect(exportMermaid(snapshot, { scope: "module", root: "root", direction: "callees" })).toBe(mermaidOut);
  });

  it("escapes Mermaid labels and preserves bracketed route paths", () => {
    const { snapshot } = report();
    const route = "app/users/[id]/{slug}/page.tsx";
    const routeSnapshot: IndexSnapshot = {
      ...snapshot,
      files: new Map(snapshot.files),
      fileImports: [
        ...snapshot.fileImports,
        {
          fromFile: "src/App.tsx",
          toFile: route,
          specifier: `./${route}`,
          line: 1,
          fromModule: "root",
          toModule: "routes",
          typeOnly: false,
          isTest: false,
        },
      ],
    };
    routeSnapshot.files.set(route, {
      path: route,
      module: "routes",
      loc: 1,
      prodLoc: 1,
      testLoc: 0,
      generated: false,
      isTest: false,
      isEntrypoint: false,
      directive: null,
      exports: 1,
      imports: 0,
    });

    const fileMermaid = exportMermaid(routeSnapshot, { scope: "file", root: route });
    expect(fileMermaid).toContain("app/users/&#91;id&#93;/&#123;slug&#125;/page.tsx");

    const app = [...snapshot.symbols.values()].find((symbol) => symbol.name === "App")!;
    const symbolSnapshot: IndexSnapshot = { ...snapshot, symbols: new Map(snapshot.symbols) };
    symbolSnapshot.symbols.set(app.id, {
      ...app,
      name: 'a&b<c>"d\ne|f`g',
    });
    const symbolMermaid = exportMermaid(symbolSnapshot, { scope: "symbol", root: app.id, depth: 1 });
    expect(symbolMermaid).toContain('a&amp;b&lt;c&gt;&quot;d&#10;e&#124;f&#96;g<br/>component');
    expect(symbolMermaid).not.toContain('a&b<c>"d');
  });

  it("escapes pipes and backticks in markdown tables and collapses diagnostics", () => {
    const { snapshot, store } = report();
    const rootModule = "bad|mod`name";
    const custom: IndexSnapshot = {
      ...snapshot,
      modules: [...snapshot.modules, rootModule],
      files: new Map(snapshot.files),
      symbols: new Map(snapshot.symbols),
      warnings: [
        {
          file: "src/a|b.ts",
          line: 3,
          code: 2322,
          message: "first line\nsecond | `line`",
          isTest: false,
        },
      ],
    };
    custom.files.set("src/bad.ts", {
      path: "src/bad.ts",
      module: rootModule,
      loc: 1,
      prodLoc: 1,
      testLoc: 0,
      generated: false,
      isTest: false,
      isEntrypoint: false,
      directive: null,
      exports: 0,
      imports: 0,
    });
    const app = [...snapshot.symbols.values()].find((symbol) => symbol.name === "App")!;
    const deadId = "sym:src/dead.ts#deadPipe";
    custom.symbols.set(app.id, { ...app, name: "App|tick`name" });
    custom.symbols.set(deadId, {
      ...app,
      id: deadId,
      name: "dead|tick`name",
      kind: "function",
      module: "root",
      file: "src/dead|file`name.ts",
      line: 1,
      endLine: 1,
      loc: 1,
      exported: false,
      defaultExport: false,
      isEntrypoint: false,
      isTest: false,
      isGenerated: false,
      parentId: null,
      eligible: true,
    });

    const markdown = exportMarkdown(custom, store);
    expect(markdown).toContain("`` bad\\|mod\\`name ``");
    expect(markdown).toContain("`` App\\|tick\\`name ``");
    expect(markdown).toContain("`` dead\\|tick\\`name ``");
    expect(markdown).toContain("`` src/dead\\|file\\`name.ts:1 ``");
    expect(markdown).toContain("- warning `src/a\\|b.ts:3` [TS2322] first line second \\| \\`line\\`");
    expect(markdown).not.toContain("first line\nsecond");
  });
});
