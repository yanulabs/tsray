import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import { DualCacheStore } from "../src/cache/store.js";
import { IndexController } from "../src/index/watch.js";
import { registerMcpTools } from "../src/tools/tools.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));

interface TestContext {
  client: Client;
  server: McpServer;
  controller: IndexController;
  store: DualCacheStore;
  tools: string[];
}

async function withClient<T>(run: (context: TestContext) => Promise<T>): Promise<T> {
  const indexer = new TsReactIndexer(fixture);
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
});
