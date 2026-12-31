import { describe, expect, it } from "vitest";
import { DatabaseSync } from "../src/cache/store/sqlite.js";
import { WorkingStore } from "../src/cache/store/working-store.js";

const warning = {
  file: "/tmp/a.ts",
  line: 3,
  code: 2322,
  message: "bad assignment",
  isTest: false,
};
const symbol = {
  id: "sym:a",
  kind: "function" as const,
  propsType: null,
  signature: "() => void",
};
const file = {
  path: "/tmp/a.ts",
  diagnostics: [warning],
  symbols: [symbol],
};

describe("working store diagnostic cache", () => {
  it("returns a cached diagnostic snapshot on a hit", () => {
    const db = new DatabaseSync(":memory:");
    const store = new WorkingStore(db);
    try {
      store.writeDiagnostics([{ projectKey: "project", epoch: "epoch-1", files: [file] }]);
      const hit = store.readDiagnostics("project", "epoch-1");
      expect(hit).not.toBeNull();
      expect(hit?.diagnostics.get(file.path)).toEqual([warning]);
      expect(hit?.symbols.get(symbol.id)).toEqual(symbol);
      expect(store.readDiagnostics("missing-project", "epoch-1")).toBeNull();
    } finally {
      store.close();
    }
  });

  it("returns null for a stale epoch and purges it on write", () => {
    const db = new DatabaseSync(":memory:");
    const store = new WorkingStore(db);
    try {
      store.writeDiagnostics([{ projectKey: "project", epoch: "epoch-1", files: [file] }]);
      expect(store.readDiagnostics("project", "epoch-2")).toBeNull();

      const updatedFile = {
        ...file,
        diagnostics: [{ ...warning, message: "updated" }],
      };
      store.writeDiagnostics([{ projectKey: "project", epoch: "epoch-2", files: [updatedFile] }]);
      expect(store.readDiagnostics("project", "epoch-1")).toBeNull();
      const hit = store.readDiagnostics("project", "epoch-2");
      expect(hit?.diagnostics.get(updatedFile.path)).toEqual(updatedFile.diagnostics);
    } finally {
      store.close();
    }
  });

  it("returns null for corrupt rows without throwing", () => {
    const db = new DatabaseSync(":memory:");
    const store = new WorkingStore(db);
    try {
      const insert = db.prepare(
        "INSERT OR REPLACE INTO diagnostic_cache (project_key, epoch, payload_json) VALUES (?, ?, ?)"
      );
      const corruptPayloads = [
        "{not json",
        JSON.stringify({ files: [] }),
        JSON.stringify([null]),
        JSON.stringify([
          {
            path: "/tmp/a.ts",
            diagnostics: [{ ...warning, isTest: "no" }],
            symbols: [],
          },
        ]),
        JSON.stringify([
          {
            path: "/tmp/a.ts",
            diagnostics: [],
            symbols: [{ ...symbol, propsType: 1 }],
          },
        ]),
      ];
      corruptPayloads.forEach((payload, index) => {
        const epoch = `corrupt-${index}`;
        insert.run("project", epoch, payload);
        expect(store.readDiagnostics("project", epoch)).toBeNull();
      });
    } finally {
      store.close();
    }
  });
});
