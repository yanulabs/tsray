import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DualCacheStore } from "../src/cache/store.js";
import { TsReactIndexer } from "../src/index/indexer.js";

vi.mock("../src/render/report-template.generated.js", () => ({
  REPORT_TEMPLATE_GZIP_BASE64: "",
}));

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("report HTML fallbacks", () => {
  it("escapes interpolated fallback values before assigning innerHTML", async () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    const htmlModule = await import("../src/render/exporters/html.js");
    const template = htmlModule.loadReportTemplate();
    expect(template).toContain("function esc(value)");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(template);
    expect(scriptMatch).not.toBeNull();

    const dangerous = '"<img src=x onerror="alert(1)">';
    const elements = new Map<string, { textContent: string; innerHTML: string }>();
    for (const id of ["title", "subtitle", "metrics", "modules", "hotspots", "dead"]) {
      elements.set(id, { textContent: "", innerHTML: "" });
    }
    elements.set("tsray-data", {
      textContent: JSON.stringify({
        project: dangerous,
        repo: dangerous,
        generated_at: "now",
        metrics: {
          files: 1,
          symbols: 1,
          components: 1,
          hooks: 1,
          modules: 1,
          edges: 0,
          cycles: 0,
          dead: 1,
        },
        coverage: { percent: 0 },
        modules: [
          {
            name: dangerous,
            files: 1,
            symbols: 1,
            prod_loc: 1,
            fan_in: 0,
            fan_out: 0,
            cycle: false,
          },
        ],
        hotspots: [
          {
            name: dangerous,
            kind: dangerous,
            file: dangerous,
            line: 1,
            complexity: 1,
            fanIn: 0,
            testReachable: false,
            riskScore: 1,
          },
        ],
        dead_code: [{ name: dangerous, kind: dangerous, file: dangerous, line: 1 }],
      }),
      innerHTML: "",
    });

    const document = { getElementById: (id: string) => elements.get(id) ?? null };
    vm.runInNewContext(scriptMatch![1]!, { document });

    for (const id of ["modules", "hotspots", "dead"]) {
      const rendered = elements.get(id)!.innerHTML;
      expect(rendered).not.toContain("<img");
      expect(rendered).not.toContain('onerror="');
      expect(rendered).toContain("&lt;img");
      expect(rendered).toContain("&quot;");
    }
  });

  it("does not expand $ replacement patterns when injecting JSON", async () => {
    const indexer = new TsReactIndexer(fixture);
    const snapshot = indexer.buildIndex({ fullDiagnostics: true });
    const store = new DualCacheStore(snapshot.root, snapshot.projectId, { overrideDb: ":memory:" });
    store.syncWorking(snapshot);
    try {
      const project = "project $& $' $` $$";
      snapshot.projectId = project;
      const template = '<script id="report-data">__TSRAY_REPORT_DATA__</script>';
      vi.spyOn(fs, "existsSync").mockReturnValue(true);
      vi.spyOn(fs, "readFileSync").mockReturnValue(template);

      const htmlModule = await import("../src/render/exporters/html.js");
      const html = htmlModule.exportHtml(snapshot, store);
      const match = /<script id="report-data">([\s\S]*?)<\/script>/.exec(html);
      expect(match).not.toBeNull();
      const parsed = JSON.parse(match![1]!) as { project: string };
      expect(parsed.project).toBe(project);
      expect(html).not.toContain("__TSRAY_REPORT_DATA__");
    } finally {
      store.close();
    }
  });
});
