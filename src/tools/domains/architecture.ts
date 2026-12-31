import { z } from "zod";
import {
  explainDependency,
  getDeadCode,
  getDependencyGraph,
  getHotspots,
  getModuleEdges,
  getModuleSummaries,
  getModuleOverview,
} from "../../index/queries.js";
import { exportDot, exportMarkdown, exportMermaid } from "../../render/exporters.js";
import type { Page } from "../response.js";
import {
  compactEdge,
  graphPaginationFields,
  pageEnvelope,
  paginate,
  paginateGraph,
} from "../response.js";
import { boolArg, numberArg, stringArg } from "../shared/args.js";
import type { ToolContext } from "../shared/context.js";
import {
  compactCoverage,
  compactModuleEdge,
  compactModuleSummary,
  fullModuleSummary,
  hotspotResult,
} from "../shared/projections.js";
import { errorResult, jsonResult, textResult } from "../shared/results.js";
import { compactTrue, maxCharsOptional, offsetOptional } from "../shared/schema.js";

type ModuleOverviewData = ReturnType<typeof getModuleOverview>;

function moduleMarkdown(
  moduleName: string,
  overview: ModuleOverviewData,
  filePage: Page<ModuleOverviewData["files"][number]>,
  dependencyPage: Page<ModuleOverviewData["dependencies"][number]>
): string {
  if (!overview.module) {
    return `# Module ${moduleName}\n\nNo module named \`${moduleName}\` was indexed.\n`;
  }
  const module = overview.module;
  const lines = [
    `# Module ${module.name}`,
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Files | ${module.files} |`,
    `| Symbols | ${module.symbols} |`,
    `| Components | ${module.components} |`,
    `| Hooks | ${module.hooks} |`,
    `| Exported | ${module.exported} |`,
    `| Prod LOC | ${module.prodLoc} |`,
    `| Test LOC | ${module.testLoc} |`,
    `| Entrypoints | ${module.entrypoints} |`,
    `| Fan-in | ${module.fanIn} |`,
    `| Fan-out | ${module.fanOut} |`,
    `| Test reachable symbols | ${module.testReachable} |`,
  ];
  if (dependencyPage.total > 0) {
    lines.push(
      "",
      "## Dependencies",
      "",
      "| Direction | Module | Imports | Symbol edges |",
      "| --- | --- | ---: | ---: |"
    );
    for (const edge of dependencyPage.items) {
      lines.push(
        `| ${edge.from === module.name ? "out" : "in"} | \`${
          edge.from === module.name ? edge.to : edge.from
        }\` | ${edge.imports} | ${edge.symbols} |`
      );
    }
    if (dependencyPage.next_offset !== null) {
      lines.push(
        "",
        `_More dependencies available at dependency_offset=${dependencyPage.next_offset}._`
      );
    }
  }
  if (overview.hotspots.length > 0) {
    lines.push(
      "",
      "## Hotspots",
      "",
      "| Symbol | Kind | File | Complexity | Fan-in | Risk |",
      "| --- | --- | --- | ---: | ---: | ---: |"
    );
    for (const hotspot of overview.hotspots) {
      lines.push(
        `| \`${hotspot.name}\` | ${hotspot.kind} | \`${hotspot.file}:${hotspot.line}\` | ${hotspot.complexity} | ${hotspot.fanIn} | ${hotspot.riskScore} |`
      );
    }
  }
  lines.push("", "## Files", "", "| File | LOC | Exports | Test |", "| --- | ---: | ---: | --- |");
  for (const file of filePage.items) {
    lines.push(
      `| \`${file.path}\` | ${file.loc} | ${file.exports} | ${file.is_test ? "yes" : "no"} |`
    );
  }
  if (filePage.next_offset !== null) {
    lines.push("", `_More files available at file_offset=${filePage.next_offset}._`);
  }
  return `${lines.join("\n")}\n`;
}

export function registerArchitectureTools(context: ToolContext): void {
  const { controller, store, register } = context;

  register(
    "get_codebase_map",
    "Module scorecard, cross-module edges, cycles, hotspots, and summary coverage (md|json|dot|mermaid).",
    {
      format: z
        .enum(["md", "json", "dot", "mermaid"])
        .default("md")
        .describe(
          "md, dot, and mermaid render the full report or module graph; json supports module, edge, detail, and hotspot filters."
        ),
      top_modules: z
        .number()
        .int()
        .min(0)
        .max(200)
        .default(0)
        .describe("JSON only: number of top modules to return (0 = all)."),
      sort_by: z
        .enum(["loc", "symbols", "fan_in", "fan_out", "name"])
        .default("loc")
        .describe("JSON only: module sort order."),
      detail: z
        .enum(["compact", "full"])
        .default("compact")
        .describe("JSON only: module and coverage projection detail."),
      summary_only: z
        .boolean()
        .default(false)
        .describe("JSON only: omit the hotspots list."),
      offset: offsetOptional.describe("JSON only: module page offset."),
      edge_limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(200)
        .describe("JSON only: maximum module edges per page."),
      edge_offset: offsetOptional.describe("JSON only: module edge page offset."),
      max_chars: maxCharsOptional,
    },
    async (args) => {
      const snapshot = await controller.getSnapshot();
      const maxChars = numberArg(args, "max_chars", 30_000);
      const format = stringArg(args, "format") ?? "md";
      if (format !== "json") {
        const unsupportedParameters: string[] = [];
        if (numberArg(args, "top_modules", 0) !== 0) unsupportedParameters.push("top_modules");
        if ((stringArg(args, "sort_by") ?? "loc") !== "loc") {
          unsupportedParameters.push("sort_by");
        }
        if ((stringArg(args, "detail") ?? "compact") !== "compact") {
          unsupportedParameters.push("detail");
        }
        if (boolArg(args, "summary_only", false)) unsupportedParameters.push("summary_only");
        if (numberArg(args, "offset", 0) !== 0) unsupportedParameters.push("offset");
        if (numberArg(args, "edge_limit", 200) !== 200) {
          unsupportedParameters.push("edge_limit");
        }
        if (numberArg(args, "edge_offset", 0) !== 0) {
          unsupportedParameters.push("edge_offset");
        }
        if (unsupportedParameters.length > 0) {
          return errorResult({
            error: "unsupported_format_options",
            format,
            unsupported_parameters: unsupportedParameters,
            hint: `format="${format}" renders the full ${
              format === "md" ? "architecture report" : "module graph"
            }; use format="json" to apply module, edge, detail, or hotspot filters.`,
          });
        }
      }
      if (format === "md") return textResult(exportMarkdown(snapshot, store), maxChars);
      if (format === "dot") {
        return textResult(exportDot(snapshot, { scope: "module" }), maxChars);
      }
      if (format === "mermaid") {
        return textResult(exportMermaid(snapshot, { scope: "module" }), maxChars);
      }

      const sortBy = stringArg(args, "sort_by") ?? "loc";
      const moduleSummaries = getModuleSummaries(snapshot).sort((a, b) => {
        switch (sortBy) {
          case "symbols":
            return b.symbols - a.symbols;
          case "fan_in":
            return b.fanIn - a.fanIn;
          case "fan_out":
            return b.fanOut - a.fanOut;
          case "name":
            return a.name.localeCompare(b.name);
          default:
            return b.prodLoc - a.prodLoc;
        }
      });
      const requestedLimit = numberArg(args, "top_modules", 0);
      const modulePage = paginate(
        moduleSummaries,
        numberArg(args, "offset", 0),
        requestedLimit > 0 ? requestedLimit : moduleSummaries.length
      );
      const coverage = store.getCoverage(snapshot);
      const detail = stringArg(args, "detail") ?? "compact";
      const compact = detail === "compact";
      const edgePage = paginate(
        getModuleEdges(snapshot),
        numberArg(args, "edge_offset", 0),
        numberArg(args, "edge_limit", 200)
      );
      const symbols = [...snapshot.symbols.values()];
      return jsonResult(
        {
          metrics: {
            files: snapshot.filesCount,
            symbols: symbols.length,
            components: symbols.filter(
              (symbol) => symbol.kind === "component" && !symbol.isTest
            ).length,
            hooks: symbols.filter((symbol) => symbol.kind === "hook" && !symbol.isTest)
              .length,
            contexts: symbols.filter(
              (symbol) => symbol.kind === "context" && !symbol.isTest
            ).length,
            edges: snapshot.edges.length,
            modules: snapshot.modules.length,
            cycles: snapshot.moduleCycles.length,
            dead: getDeadCode(snapshot, false).length,
            prod_errors: snapshot.prodErrors.length,
            warnings: snapshot.warnings.length,
            loc: moduleSummaries.reduce((total, module) => total + module.prodLoc, 0),
          },
          coverage: compact ? compactCoverage(coverage) : coverage,
          modules: modulePage.items.map((module) =>
            compact ? compactModuleSummary(module) : fullModuleSummary(module)
          ),
          ...pageEnvelope(modulePage),
          total_modules: modulePage.total,
          module_edges: edgePage.items.map((edge) => compactModuleEdge(edge, compact)),
          total_module_edges: edgePage.total,
          edge_offset: edgePage.offset,
          edge_limit: edgePage.limit,
          next_edge_offset: edgePage.next_offset,
          module_cycles: snapshot.moduleCycles,
          hotspots: boolArg(args, "summary_only", false)
            ? []
            : getHotspots(snapshot, 20).map(hotspotResult),
          truncated: modulePage.truncated || edgePage.truncated,
          detail,
        },
        maxChars
      );
    }
  );

  register(
    "get_module_overview",
    "Compact module rollup with files, dependencies, hotspots, and test reachability.",
    {
      module: z.string(),
      format: z
        .enum(["md", "json"])
        .default("json")
        .describe("md and json both honor file and dependency pagination."),
      file_limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum files per page in md and json."),
      file_offset: offsetOptional.describe("File page offset in md and json."),
      dependency_limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(100)
        .describe("Maximum dependencies per page in md and json."),
      dependency_offset: offsetOptional.describe("Dependency page offset in md and json."),
      compact: compactTrue.describe(
        "JSON projection detail; markdown always includes the full module metrics."
      ),
      max_chars: maxCharsOptional,
    },
    async (args) => {
      const snapshot = await controller.getSnapshot();
      const moduleName = stringArg(args, "module");
      if (!moduleName) return errorResult({ error: "module_required" });
      const maxChars = numberArg(args, "max_chars", 20_000);
      const overview = getModuleOverview(snapshot, moduleName);
      const filePage = paginate(
        overview.files,
        numberArg(args, "file_offset", 0),
        numberArg(args, "file_limit", 100)
      );
      const dependencyPage = paginate(
        overview.dependencies,
        numberArg(args, "dependency_offset", 0),
        numberArg(args, "dependency_limit", 100)
      );
      if (stringArg(args, "format") === "md") {
        return textResult(
          moduleMarkdown(moduleName, overview, filePage, dependencyPage),
          maxChars
        );
      }
      const compact = boolArg(args, "compact", true);
      return jsonResult(
        {
          module: overview.module
            ? compact
              ? compactModuleSummary(overview.module)
              : fullModuleSummary(overview.module)
            : null,
          dependencies: dependencyPage.items.map((edge) =>
            compactModuleEdge(edge, compact)
          ),
          total_dependencies: dependencyPage.total,
          dependency_offset: dependencyPage.offset,
          dependency_limit: dependencyPage.limit,
          next_dependency_offset: dependencyPage.next_offset,
          hotspots: overview.hotspots.map(hotspotResult),
          files: filePage.items,
          ...pageEnvelope(filePage),
          total_files: filePage.total,
          file_offset: filePage.offset,
          file_limit: filePage.limit,
          next_file_offset: filePage.next_offset,
          truncated: filePage.truncated || dependencyPage.truncated,
        },
        maxChars
      );
    }
  );

  register(
    "get_dependency_graph",
    "Module or file dependency BFS with fan-in/fan-out ranking (json|dot|mermaid).",
    {
      format: z.enum(["json", "dot", "mermaid"]).default("json"),
      scope: z.enum(["module", "file"]).default("module"),
      root: z.string().optional(),
      depth: z.number().int().min(1).max(10).default(2),
      direction: z.enum(["out", "in", "both"]).default("both"),
      max_nodes: z.number().int().min(1).max(5000).default(500),
      max_edges: z.number().int().min(1).max(20_000).default(2000),
      node_offset: offsetOptional,
      edge_offset: offsetOptional,
      rank_limit: z.number().int().min(1).max(1000).default(100),
      max_chars: maxCharsOptional,
    },
    async (args) => {
      const snapshot = await controller.getSnapshot();
      const maxChars = numberArg(args, "max_chars", 30_000);
      const format = stringArg(args, "format") ?? "json";
      const scope = (stringArg(args, "scope") as "module" | "file" | undefined) ?? "module";
      const root = stringArg(args, "root");
      const depth = numberArg(args, "depth", 2);
      const direction =
        (stringArg(args, "direction") as "out" | "in" | "both" | undefined) ??
        "both";
      if (format === "dot") {
        return textResult(
          exportDot(snapshot, { scope, root, depth, direction }),
          maxChars
        );
      }
      if (format === "mermaid") {
        return textResult(
          exportMermaid(snapshot, { scope, root, depth, direction }),
          maxChars
        );
      }
      const graph = getDependencyGraph(snapshot, { scope, root, depth, direction });
      const graphPagination = paginateGraph(graph, {
        nodeOffset: numberArg(args, "node_offset", 0),
        nodeLimit: numberArg(args, "max_nodes", 500),
        edgeOffset: numberArg(args, "edge_offset", 0),
        edgeLimit: numberArg(args, "max_edges", 2000),
      });
      return jsonResult(
        {
          scope,
          nodes: graphPagination.nodePage.items,
          edges: graphPagination.edgePage.items,
          rank: graph.rank.slice(0, numberArg(args, "rank_limit", 100)),
          ...graphPaginationFields(graphPagination),
        },
        maxChars
      );
    }
  );

  register(
    "explain_dependency",
    "Exact imports, symbol edges, and file:line sites behind a module-to-module dependency.",
    {
      from: z.string(),
      to: z.string(),
      include_tests: z.boolean().default(false),
      limit: z.number().int().min(1).max(1000).default(100),
      offset: offsetOptional,
      symbol_limit: z.number().int().min(1).max(1000).default(100),
      symbol_offset: offsetOptional,
      max_chars: maxCharsOptional,
    },
    async (args) => {
      const snapshot = await controller.getSnapshot();
      const from = stringArg(args, "from");
      const to = stringArg(args, "to");
      if (!from || !to) return errorResult({ error: "from_and_to_required" });
      const result = explainDependency(snapshot, from, to, {
        includeTests: boolArg(args, "include_tests", false),
      });
      const page = paginate(
        result.file_imports,
        numberArg(args, "offset", 0),
        numberArg(args, "limit", 100)
      );
      const symbolPage = paginate(
        result.symbol_edges,
        numberArg(args, "symbol_offset", 0),
        numberArg(args, "symbol_limit", 100)
      );
      const symbolsPage = paginate(
        result.symbols,
        numberArg(args, "symbol_offset", 0),
        numberArg(args, "symbol_limit", 100)
      );
      return jsonResult(
        {
          from,
          to,
          file_imports: page.items,
          ...pageEnvelope(page),
          total_file_imports: page.total,
          symbol_edges: symbolPage.items.map(compactEdge),
          total_symbol_edges: symbolPage.total,
          symbol_offset: symbolPage.offset,
          symbol_limit: symbolPage.limit,
          next_symbol_offset: symbolPage.next_offset,
          symbol_edges_truncated: symbolPage.truncated,
          symbols: symbolsPage.items,
          total_symbols: symbolsPage.total,
          symbols_truncated: symbolsPage.truncated,
          truncated: page.truncated || symbolPage.truncated || symbolsPage.truncated,
        },
        numberArg(args, "max_chars", 20_000)
      );
    }
  );
}
