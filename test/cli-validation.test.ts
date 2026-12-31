import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { UsageError } from "../src/cli/command-context.js";
import {
  handleDiff,
  parseDiffFormat,
} from "../src/cli/commands/diff-command.js";
import {
  handleExport,
  parseExportDepth,
  parseExportScope,
} from "../src/cli/commands/export-command.js";
import {
  handleServe,
  parseServeSettings,
} from "../src/cli/commands/serve.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-cli-"));
  cleanup.push(directory);
  return directory;
}

function captureThrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("expected action to throw");
}

async function captureRejection(
  action: () => Promise<unknown>
): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("expected action to reject");
}

describe("CLI flag validation", () => {
  describe("diff --format", () => {
    it("accepts md and json and defaults to json", () => {
      expect(parseDiffFormat(undefined)).toBe("json");
      expect(parseDiffFormat("json")).toBe("json");
      expect(parseDiffFormat("md")).toBe("md");
    });

    it("rejects unsupported formats with UsageError", () => {
      for (const format of ["markdown", "yaml", "JSON", ""]) {
        const error = captureThrown(() => parseDiffFormat(format));
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).toContain(
          `Invalid --format: ${format}`
        );
      }
    });

    it("rejects unsupported formats before running the diff", () => {
      const error = captureThrown(() =>
        handleDiff(["/definitely/missing-repo"], { format: "yaml" })
      );
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toBe(
        "Invalid --format: yaml (valid formats: md, json)"
      );
    });
  });

  describe("export --scope and --depth", () => {
    it("accepts valid scopes and depths with defaults", () => {
      expect(parseExportScope(undefined)).toBe("module");
      expect(parseExportScope("module")).toBe("module");
      expect(parseExportScope("file")).toBe("file");
      expect(parseExportScope("symbol")).toBe("symbol");
      expect(parseExportDepth(undefined)).toBe(2);
      expect(parseExportDepth("1")).toBe(1);
      expect(parseExportDepth("5")).toBe(5);
    });

    it("rejects invalid scopes with UsageError", () => {
      for (const scope of ["invalid", "MODULE", ""]) {
        const error = captureThrown(() => parseExportScope(scope));
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).toContain(
          `Invalid --scope: ${scope}`
        );
      }
    });

    it("rejects invalid depths with UsageError", () => {
      for (const depth of ["abc", "0", "-1", "1.5", "", "  "]) {
        const error = captureThrown(() => parseExportDepth(depth));
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).toContain(`Invalid --depth:`);
      }
    });

    it("rejects invalid graph options before opening the cache store", () => {
      const root = temporary();
      const db = path.join(root, "should-not-exist.db");
      const target = path.join(root, "missing-project");
      for (const values of [
        { db, scope: "invalid" },
        { db, depth: "abc" },
        { db, depth: "0" },
      ]) {
        const error = captureThrown(() =>
          handleExport(["dot", target], values)
        );
        expect(error).toBeInstanceOf(UsageError);
      }
      expect(fs.existsSync(db)).toBe(false);
    });
  });

  describe("serve flags", () => {
    it("parses valid log level, port, and port range", () => {
      expect(
        parseServeSettings({
          "log-level": "error",
          port: "0",
          "port-range": "0",
        })
      ).toEqual({ logLevel: "error", port: 0, portRange: 0 });
    });

    it("rejects invalid serve values with UsageError", () => {
      const cases: Array<{
        values: Record<string, string>;
        message: string;
      }> = [
        {
          values: { "log-level": "verbose" },
          message: "Invalid --log-level: verbose",
        },
        {
          values: { "log-level": "info", port: "not-a-port" },
          message: "Invalid port: not-a-port",
        },
        {
          values: { "log-level": "info", port: "70000" },
          message: "Invalid port: 70000",
        },
        {
          values: {
            "log-level": "info",
            port: "4321",
            "port-range": "-1",
          },
          message: "Invalid port range: -1",
        },
        {
          values: {
            "log-level": "info",
            port: "4321",
            "port-range": "1.5",
          },
          message: "Invalid port range: 1.5",
        },
      ];
      for (const { values, message } of cases) {
        const error = captureThrown(() => parseServeSettings(values));
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).toBe(message);
      }
    });

    it("rejects invalid serve flags before creating the indexer and cache store", async () => {
      const root = temporary();
      const db = path.join(root, "should-not-exist.db");
      const target = path.join(root, "missing-project");
      const cases: Array<{
        values: Record<string, string>;
        message: string;
      }> = [
        {
          values: { "log-level": "verbose" },
          message: "Invalid --log-level: verbose",
        },
        {
          values: { "log-level": "info", port: "not-a-port" },
          message: "Invalid port: not-a-port",
        },
        {
          values: {
            "log-level": "info",
            port: "4321",
            "port-range": "-1",
          },
          message: "Invalid port range: -1",
        },
      ];
      for (const { values, message } of cases) {
        const error = await captureRejection(() =>
          handleServe([target], { ...values, db })
        );
        expect(error).toBeInstanceOf(UsageError);
        expect((error as Error).message).toBe(message);
      }
      expect(fs.existsSync(db)).toBe(false);
    });
  });
});
