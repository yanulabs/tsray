import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import { DualCacheStore } from "../src/cache/store.js";
import { IndexController } from "../src/index/watch.js";
import { matchesProjectFilter } from "../src/tools/domains/project.js";
import { registerMcpTools } from "../src/tools/tools.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

interface TestContext {
  client: Client;
  server: McpServer;
  controller: IndexController;
  store: DualCacheStore;
  tools: string[];
}

async function withClientAt<T>(
  root: string,
  run: (context: TestContext) => Promise<T>
): Promise<T> {
  const indexer = new TsReactIndexer(root);
  const store = new DualCacheStore(indexer.root, indexer.projectId, { overrideDb: ":memory:" });
  const controller = new IndexController(indexer, store);
  const server = new McpServer({ name: "tsray-tools-test", version: "0.0.0" });
  const tools = registerMcpTools(server, controller, store);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    return await run({ client, server, controller, store, tools });
  } finally {
    await server.close();
    await client.close();
    await controller.stop();
    store.close();
  }
}

async function withClient<T>(run: (context: TestContext) => Promise<T>): Promise<T> {
  return withClientAt(fixture, run);
}

function temporarySourceProject(source: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-tools-api-src-"));
  cleanup.push(directory);
  fs.mkdirSync(path.join(directory, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "source-fixture", private: true })
  );
  fs.writeFileSync(
    path.join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  fs.writeFileSync(path.join(directory, "src", "index.ts"), source);
  return directory;
}

function temporaryWorkspace(projectPath: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-tools-api-"));
  cleanup.push(directory);
  fs.mkdirSync(path.join(directory, projectPath, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "upper-workspace",
      private: true,
      workspaces: ["packages/*"],
    })
  );
  fs.writeFileSync(
    path.join(directory, "tsconfig.json"),
    JSON.stringify({
      files: [],
      references: [{ path: `./${projectPath}` }],
    })
  );
  fs.writeFileSync(
    path.join(directory, projectPath, "package.json"),
    JSON.stringify({ name: "@fixture/MyApp", private: true, main: "./src/index.ts" })
  );
  fs.writeFileSync(
    path.join(directory, projectPath, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        composite: true,
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  fs.writeFileSync(
    path.join(directory, projectPath, "src", "index.ts"),
    "export function hello(): string {\n  return \"hi\";\n}\n"
  );
  return directory;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((item) => item.text ?? "").join("\n");
}

async function callJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return JSON.parse(textOf(result)) as T;
}

interface StandardPagination {
  total: number;
  offset: number;
  limit: number;
  next_offset: number | null;
  truncated: boolean;
}

function expectStandardPagination(payload: Record<string, unknown>): StandardPagination {
  expect(payload).toHaveProperty("total");
  expect(payload).toHaveProperty("offset");
  expect(payload).toHaveProperty("limit");
  expect(payload).toHaveProperty("next_offset");
  expect(payload).toHaveProperty("truncated");
  expect(typeof payload.total).toBe("number");
  expect(typeof payload.offset).toBe("number");
  expect(typeof payload.limit).toBe("number");
  expect(payload.next_offset === null || typeof payload.next_offset === "number").toBe(true);
  expect(typeof payload.truncated).toBe("boolean");
  return payload as unknown as StandardPagination;
}

describe("MCP tool API regressions", () => {
  it("honors the maxDepth alias on get_impact_analysis", async () => {
    await withClient(async ({ client }) => {
      const alias = await callJson<{ transitive_count: number }>(
        client,
        "get_impact_analysis",
        { symbol_id: "useTheme", maxDepth: 1 }
      );
      expect(alias.transitive_count).toBe(1);

      const snakeCase = await callJson<{ transitive_count: number }>(
        client,
        "get_impact_analysis",
        { symbol_id: "useTheme", max_depth: 1 }
      );
      expect(snakeCase.transitive_count).toBe(1);

      const deeper = await callJson<{ transitive_count: number }>(
        client,
        "get_impact_analysis",
        { symbol_id: "useTheme", maxDepth: 2 }
      );
      expect(deeper.transitive_count).toBe(2);
    });
  }, 60_000);

  it("accepts symbolId and preserves ambiguous_symbol candidates in get_summary_context", async () => {
    await withClient(async ({ client }) => {
      const aliased = await callJson<{
        items: Array<{ symbol: { id: string } }>;
      }>(client, "get_summary_context", {
        symbolId: "sym:src/App.tsx#App",
        include_source: false,
      });
      expect(aliased.items).toHaveLength(1);
      expect(aliased.items[0]!.symbol.id).toBe("sym:src/App.tsx#App");

      const ambiguous = await callJson<{
        items: Array<{
          id: string;
          error: string;
          input?: string;
          hint?: string;
          candidates?: Array<{
            id: string;
            name: string;
            kind: string;
            file: string;
            line: number;
          }>;
        }>;
      }>(client, "get_summary_context", { symbol_id: "B" });
      expect(ambiguous.items).toHaveLength(1);
      const item = ambiguous.items[0]!;
      expect(item.id).toBe("B");
      expect(item.error).toBe("ambiguous_symbol");
      expect(item.input).toBe("B");
      expect(item.hint).toEqual(expect.any(String));
      expect(item.candidates?.length).toBeGreaterThan(1);
      for (const candidate of item.candidates ?? []) {
        expect(candidate).toMatchObject({
          id: expect.any(String),
          name: expect.any(String),
          kind: expect.any(String),
          file: expect.any(String),
          line: expect.any(Number),
        });
      }
      expect(item.candidates?.some((candidate) => candidate.name === "Button")).toBe(true);

      const missing = await callJson<{
        items: Array<{ id: string; error: string }>;
      }>(client, "get_summary_context", { symbol_id: "does-not-exist" });
      expect(missing.items[0]).toEqual({ id: "does-not-exist", error: "not_found" });
    });
  }, 60_000);

  it("paginates get_summary_context with offset and a usable cursor", async () => {
    await withClient(async ({ client }) => {
      const symbolIds = Array.from(
        { length: 25 },
        (_, index) => `sym:missing.ts#Missing${index}`
      );
      const request = {
        symbol_ids: symbolIds,
        symbol_id: "sym:missing.ts#Extra",
        include_source: false,
      };
      const first = await callJson<{
        total: number;
        offset: number;
        limit: number;
        next_offset: number | null;
        returned: number;
        truncated: boolean;
        items: Array<{ id: string }>;
      }>(client, "get_summary_context", request);
      expect(first).toMatchObject({
        total: 26,
        offset: 0,
        limit: 25,
        next_offset: 25,
        returned: 25,
        truncated: true,
      });
      expect(first.items).toHaveLength(25);
      expect(first.items.some((item) => item.id === "sym:missing.ts#Extra")).toBe(false);

      const second = await callJson<typeof first>(client, "get_summary_context", {
        ...request,
        offset: 25,
      });
      expect(second).toMatchObject({
        total: 26,
        offset: 25,
        limit: 25,
        next_offset: null,
        returned: 1,
        truncated: false,
      });
      expect(second.items.map((item) => item.id)).toEqual(["sym:missing.ts#Extra"]);

      const pastEnd = await callJson<typeof first>(client, "get_summary_context", {
        ...request,
        offset: 30,
      });
      expect(pastEnd).toMatchObject({
        total: 26,
        offset: 30,
        next_offset: null,
        returned: 0,
        truncated: false,
        items: [],
      });
    });
  }, 60_000);

  it("marks find_implementations as truncated when any implementation page is truncated", async () => {
    const root = temporarySourceProject(
      [
        "export interface Shape {",
        "  area(): number;",
        "}",
        "export class Square implements Shape {",
        "  area(): number {",
        "    return 1;",
        "  }",
        "}",
        "export class Circle implements Shape {",
        "  area(): number {",
        "    return 2;",
        "  }",
        "}",
      ].join("\n")
    );
    await withClientAt(root, async ({ client }) => {
      const first = await callJson<{
        total: number;
        offset: number;
        limit: number;
        next_offset: number | null;
        truncated: boolean;
        interfaces: Array<{
          name: string;
          total_implementations: number;
          implementations_truncated: boolean;
          next_implementation_offset: number | null;
        }>;
      }>(client, "find_implementations", { limit: 1, implementation_limit: 1 });
      expect(first.total).toBe(1);
      expect(first.offset).toBe(0);
      expect(first.limit).toBe(1);
      expect(first.next_offset).toBeNull();
      expect(first.truncated).toBe(true);
      expect(first.interfaces).toHaveLength(1);
      expect(first.interfaces[0]).toMatchObject({
        name: "Shape",
        total_implementations: 2,
        implementations_truncated: true,
        next_implementation_offset: 1,
      });

      const second = await callJson<typeof first>(
        client,
        "find_implementations",
        { limit: 1, implementation_limit: 1, implementation_offset: 1 }
      );
      expect(second.truncated).toBe(false);
      expect(second.interfaces[0]).toMatchObject({
        total_implementations: 2,
        implementations_truncated: false,
        next_implementation_offset: null,
      });
    });
  }, 60_000);

  it("includes standard pagination envelopes on every paginated tool", async () => {
    await withClient(async ({ client }) => {
      const lookup = expectStandardPagination(
        await callJson(client, "lookup_symbol", { query: "Button", limit: 1 })
      );
      expect(lookup.total).toBeGreaterThan(1);
      expect(lookup.limit).toBe(1);
      expect(lookup.next_offset).toBe(1);
      expect(lookup.truncated).toBe(true);

      const apiSurface = expectStandardPagination(
        await callJson(client, "get_api_surface", { limit: 1 })
      );
      expect(apiSurface.total).toBeGreaterThan(1);
      expect(apiSurface.next_offset).toBe(1);
      expect(apiSurface.truncated).toBe(true);

      const references = expectStandardPagination(
        await callJson(client, "get_references", {
          symbol_id: "Button",
          limit: 1,
        })
      );
      expect(references.truncated).toBe(references.next_offset !== null);

      const implementations = expectStandardPagination(
        await callJson(client, "find_implementations", { limit: 1 })
      );
      expect(implementations.truncated).toBe(implementations.next_offset !== null);

      const codebaseMap = await callJson<Record<string, unknown>>(
        client,
        "get_codebase_map",
        { format: "json", top_modules: 1 }
      );
      const codebasePagination = expectStandardPagination(codebaseMap);
      expect(codebasePagination.total).toBe(codebaseMap.total_modules);
      expect(codebaseMap.offset).toBe(0);
      expect(codebaseMap.next_offset).toBe(1);
      expect(codebasePagination.truncated).toBe(true);

      const overview = await callJson<Record<string, unknown>>(
        client,
        "get_module_overview",
        { module: "root", file_limit: 1 }
      );
      const overviewPagination = expectStandardPagination(overview);
      expect(overviewPagination.total).toBe(overview.total_files);
      expect(overview.offset).toBe(overview.file_offset);
      expect(overview.limit).toBe(overview.file_limit);
      expect(overview.next_offset).toBe(overview.next_file_offset);
      expect(overview.next_offset).toBe(1);
      expect(overviewPagination.truncated).toBe(true);

      const dependency = await callJson<Record<string, unknown>>(
        client,
        "explain_dependency",
        { from: "root", to: "components", symbol_limit: 1 }
      );
      const dependencyPagination = expectStandardPagination(dependency);
      expect(dependencyPagination.total).toBe(dependency.total_file_imports);
      expect(dependencyPagination.next_offset).toBe(dependency.next_offset);
      expect(dependencyPagination.truncated).toBe(
        dependency.next_offset !== null ||
          Boolean(dependency.symbol_edges_truncated) ||
          Boolean(dependency.symbols_truncated)
      );

      const impact = await callJson<Record<string, unknown>>(
        client,
        "get_impact_analysis",
        { symbol_id: "useTheme" }
      );
      const impactPagination = expectStandardPagination(impact);
      expect(impactPagination.total).toBe(impact.direct_references_count);
      expect(impactPagination.offset).toBe(impact.direct_offset);
      expect(impactPagination.limit).toBe(impact.direct_limit);
      expect(impactPagination.next_offset).toBe(impact.next_direct_offset);
      expect(impactPagination.truncated).toBe(impact.impact_truncated);

      const dependencyGraph = await callJson<Record<string, unknown>>(
        client,
        "get_dependency_graph",
        { scope: "module", max_nodes: 1 }
      );
      const dependencyGraphPagination = expectStandardPagination(dependencyGraph);
      expect(dependencyGraphPagination.total).toBe(dependencyGraph.total_nodes);
      expect(dependencyGraphPagination.offset).toBe(dependencyGraph.node_offset);
      expect(dependencyGraphPagination.limit).toBe(dependencyGraph.node_limit);
      expect(dependencyGraphPagination.next_offset).toBe(
        dependencyGraph.next_node_offset
      );

      const callGraph = await callJson<Record<string, unknown>>(
        client,
        "get_call_graph",
        { symbol_id: "App", max_nodes: 1 }
      );
      const callGraphPagination = expectStandardPagination(callGraph);
      expect(callGraphPagination.total).toBe(callGraph.total_nodes);
      expect(callGraphPagination.offset).toBe(callGraph.node_offset);
      expect(callGraphPagination.limit).toBe(callGraph.node_limit);
      expect(callGraphPagination.next_offset).toBe(callGraph.next_node_offset);

      const componentTree = await callJson<Record<string, unknown>>(
        client,
        "get_component_tree",
        { symbol_id: "App", max_nodes: 1 }
      );
      const componentTreePagination = expectStandardPagination(componentTree);
      expect(componentTreePagination.total).toBe(componentTree.total_nodes);
      expect(componentTreePagination.offset).toBe(componentTree.node_offset);
      expect(componentTreePagination.limit).toBe(componentTree.node_limit);
      expect(componentTreePagination.next_offset).toBe(
        componentTree.next_node_offset
      );

      const info = await callJson<Record<string, unknown>>(
        client,
        "project_info",
        { verbose: true, limit: 1 }
      );
      const infoPagination = expectStandardPagination(info);
      expect(infoPagination.total).toBe(info.total_projects);
      expect(infoPagination.offset).toBe(0);
      expect(infoPagination.limit).toBe(1);
      expect(info.next_offset).toBe(info.has_more ? 1 : null);
      expect(infoPagination.truncated).toBe(info.has_more);

      const summaryContext = await callJson<Record<string, unknown>>(
        client,
        "get_summary_context",
        { symbolId: "sym:src/App.tsx#App", include_source: false }
      );
      const summaryPagination = expectStandardPagination(summaryContext);
      expect(summaryPagination.total).toBe(1);
      expect(summaryPagination.offset).toBe(0);
      expect(summaryPagination.limit).toBe(25);
      expect(summaryPagination.next_offset).toBeNull();
      expect(summaryPagination.truncated).toBe(false);
      expect(summaryContext.returned).toBe(1);
    });
  }, 60_000);

  it("rejects inapplicable get_codebase_map filters on text formats and applies module limits to markdown", async () => {
    await withClient(async ({ client }) => {
      const md = await client.callTool({ name: "get_codebase_map", arguments: {} });
      expect(md.isError).toBeFalsy();
      expect(textOf(md)).toContain("# Architecture Report:");

      for (const format of ["md", "dot", "mermaid"] as const) {
        const rejected = await client.callTool({
          name: "get_codebase_map",
          arguments: { format, top_modules: 1, summary_only: true },
        });
        expect(rejected.isError).toBe(true);
        const payload = JSON.parse(textOf(rejected)) as {
          error: string;
          format: string;
          unsupported_parameters: string[];
        };
        expect(payload.error).toBe("unsupported_format_options");
        expect(payload.format).toBe(format);
        expect(payload.unsupported_parameters).toEqual(
          expect.arrayContaining(["top_modules", "summary_only"])
        );
      }

      const json = await callJson<{
        hotspots: unknown[];
        modules: unknown[];
        total_modules: number;
      }>(client, "get_codebase_map", {
        format: "json",
        top_modules: 1,
        summary_only: true,
      });
      expect(json.modules).toHaveLength(1);
      expect(json.total_modules).toBe(2);
      expect(json.hotspots).toEqual([]);

      const overviewMd = await client.callTool({
        name: "get_module_overview",
        arguments: { module: "root", format: "md", file_limit: 2 },
      });
      expect(overviewMd.isError).toBeFalsy();
      const markdown = textOf(overviewMd);
      const fileRows = markdown.match(
        /\| `src\/[^`]+` \| \d+ \| \d+ \| (?:yes|no) \|/g
      );
      expect(fileRows).toHaveLength(2);
      expect(markdown).toContain("`src/App.test.tsx`");
      expect(markdown).toContain("`src/App.tsx`");
      expect(markdown).not.toContain("`src/utils.ts`");
      expect(markdown).toContain("More files available at file_offset=2.");

      const nextFilePage = await client.callTool({
        name: "get_module_overview",
        arguments: { module: "root", format: "md", file_limit: 2, file_offset: 2 },
      });
      const nextMarkdown = textOf(nextFilePage);
      expect(nextMarkdown).toContain("`src/main.tsx`");
      expect(nextMarkdown).toContain("`src/theme.tsx`");
      expect(nextMarkdown).not.toContain("`src/App.test.tsx`");
      expect(nextMarkdown).toContain("More files available at file_offset=4.");

      const withDependency = textOf(
        await client.callTool({
          name: "get_module_overview",
          arguments: { module: "root", format: "md" },
        })
      );
      expect(withDependency).toContain("| out | `components` |");
      const dependencyPage = textOf(
        await client.callTool({
          name: "get_module_overview",
          arguments: {
            module: "root",
            format: "md",
            dependency_offset: 1,
            dependency_limit: 1,
          },
        })
      );
      expect(dependencyPage).not.toContain("| out | `components` |");
    });
  }, 60_000);

  it("documents every registered tool and parameter in SKILL.md", async () => {
    const skillPath = fileURLToPath(
      new URL("../.opencode/skills/tsray/SKILL.md", import.meta.url)
    );
    const skill = fs.readFileSync(skillPath, "utf8");
    const catalogStart = skill.indexOf("## Tool catalog");
    const catalogEnd = skill.indexOf("## Response efficiency");
    expect(catalogStart).toBeGreaterThan(-1);
    expect(catalogEnd).toBeGreaterThan(catalogStart);
    const rows = new Map<string, string>();
    for (const line of skill.slice(catalogStart, catalogEnd).split("\n")) {
      const match = /^\| `([^`]+)` \| (.+) \|$/.exec(line);
      if (match) rows.set(match[1]!, match[2]!);
    }

    await withClient(async ({ client }) => {
      const listed = await client.listTools();
      expect([...rows.keys()].sort()).toEqual(
        listed.tools.map((tool) => tool.name).sort()
      );
      for (const tool of listed.tools) {
        const row = rows.get(tool.name)!;
        const tokens = new Set(
          [...row.matchAll(/`([^`]+)`/g)].map((match) => match[1]!)
        );
        const properties = Object.keys(tool.inputSchema.properties ?? {});
        expect(properties.length).toBeGreaterThan(0);
        for (const param of properties) {
          expect(
            tokens.has(param),
            `${tool.name} should document parameter ${param}`
          ).toBe(true);
        }
      }
    });
  }, 60_000);

  it("matches project_info filters case-insensitively across glob patterns and uppercase paths", async () => {
    expect(matchesProjectFilter("packages/MyApp/*", "packages/MyApp/tsconfig.json")).toBe(true);
    expect(matchesProjectFilter("PACKAGES/MYAPP/*", "packages/MyApp/tsconfig.json")).toBe(true);
    expect(matchesProjectFilter("myapp/tsconfig", "packages/MyApp/tsconfig.json")).toBe(true);

    const root = temporaryWorkspace("packages/MyApp");
    await withClientAt(root, async ({ client }) => {
      const filtered = await callJson<{
        total_projects: number;
        returned: number;
        projects: Array<{ project: string }>;
        project_configs: Array<{ path: string; file_count: number }>;
        project_filter: string | null;
      }>(client, "project_info", {
        verbose: true,
        project_filter: "packages/MyApp/*",
      });
      expect(filtered.total_projects).toBe(1);
      expect(filtered.returned).toBe(1);
      expect(filtered.projects).toHaveLength(1);
      expect(filtered.projects[0]!.project).toBe("packages/MyApp/tsconfig.json");
      expect(filtered.project_configs.map((config) => config.path)).toContain(
        "packages/MyApp/tsconfig.json"
      );
      expect(filtered.project_filter).toBe("packages/myapp/*");
    });
  }, 60_000);
});
