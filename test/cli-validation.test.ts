import { describe, expect, it } from "vitest";
import { UsageError } from "../src/cli/command-context.js";
import {
  handleDiff,
  parseDiffFormat,
} from "../src/cli/commands/diff-command.js";

function captureThrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("expected action to throw");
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
});
