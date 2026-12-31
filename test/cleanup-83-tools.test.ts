import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { DualCacheStore } from "../src/cache/store.js";
import { getFanCounts } from "../src/index/queries.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import { IndexController } from "../src/index/watch.js";
import { registerMcpTools } from "../src/tools/tools.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((item) => item.text ?? "").join("\n");
}

async function connectSummaryTools() {
  const indexer = new TsReactIndexer(fixture);
  const store = new DualCacheStore(indexer.root, indexer.projectId, {
    overrideDb: ":memory:",
  });
  const controller = new IndexController(indexer, store);
  const server = new McpServer({ name: "tsray-cleanup-83", version: "0.0.0" });
  registerMcpTools(server, controller, store);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "cleanup-83", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, server, controller, store };
}

describe("#83 stale summary fan-in and pagination", () => {
  it("serves store fan-in with full filtered pagination", async () => {
    const { client, server, controller, store } = await connectSummaryTools();
    try {
      const firstResult = await client.callTool({
        name: "list_stale_summaries",
        arguments: { limit: 1 },
      });
      expect(firstResult.isError).toBeFalsy();
      const first = JSON.parse(textOf(firstResult)) as {
        total: number;
        next_offset: number | null;
        symbols: Array<{ id: string; fan_in: number }>;
      };
      expect(first.symbols).toHaveLength(1);
      expect(first.total).toBeGreaterThan(1);
      expect(first.next_offset).toBe(1);

      const allResult = await client.callTool({
        name: "list_stale_summaries",
        arguments: { limit: 500 },
      });
      const all = JSON.parse(textOf(allResult)) as {
        total: number;
        symbols: Array<{
          id: string;
          module: string;
          kind: string;
          fan_in: number;
        }>;
      };
      expect(all.symbols).toHaveLength(all.total);
      const snapshot = await controller.getSnapshot();
      for (const item of all.symbols) {
        expect(item.fan_in).toBe(getFanCounts(snapshot, item.id).fanIn);
      }
      expect(all.symbols.some((item) => item.fan_in > 0)).toBe(true);

      const secondResult = await client.callTool({
        name: "list_stale_summaries",
        arguments: { limit: 1, offset: 1 },
      });
      const second = JSON.parse(textOf(secondResult)) as {
        symbols: Array<{ id: string }>;
      };
      expect(second.symbols[0]?.id).toBe(all.symbols[1]?.id);

      const moduleName = all.symbols[0]!.module;
      const kind = all.symbols[0]!.kind;
      const filteredResult = await client.callTool({
        name: "list_stale_summaries",
        arguments: { module: moduleName, kind, limit: 500 },
      });
      const filtered = JSON.parse(textOf(filteredResult)) as {
        total: number;
        symbols: Array<{ id: string }>;
      };
      const expected = all.symbols.filter(
        (item) => item.module === moduleName && item.kind === kind
      );
      expect(filtered.total).toBe(expected.length);
      expect(filtered.symbols.map((item) => item.id)).toEqual(
        expected.map((item) => item.id)
      );
    } finally {
      await server.close();
      await client.close();
      await controller.stop();
      store.close();
    }
  }, 60_000);
});
