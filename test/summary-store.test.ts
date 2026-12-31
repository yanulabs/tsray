import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DualCacheStore } from "../src/cache/store.js";
import { TsReactIndexer } from "../src/index/indexer.js";
import { getFanCounts } from "../src/index/queries.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));

describe("summary store stale listing", () => {
  it("reports real fan-in for stale summaries", () => {
    const indexer = new TsReactIndexer(fixture);
    const snapshot = indexer.buildIndex({ fullDiagnostics: true });
    const store = new DualCacheStore(snapshot.root, snapshot.projectId, { overrideDb: ":memory:" });
    try {
      const stale = store.listStale(snapshot, snapshot.symbols.size);
      expect(stale.length).toBeGreaterThan(0);
      for (const item of stale) {
        expect(item.fan_in).toBe(getFanCounts(snapshot, item.id).fanIn);
      }
      expect(stale.some((item) => item.fan_in > 0)).toBe(true);
    } finally {
      store.close();
    }
  });
});
