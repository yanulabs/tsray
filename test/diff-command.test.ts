import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UsageError } from "../src/cli/command-context.js";
import { handleDiff } from "../src/cli/commands/diff-command.js";

describe("diff command", () => {
  it("rejects unknown --fail-on gates before touching the repository", () => {
    const missing = path.join(os.tmpdir(), "tsray-diff-command-missing");
    const run = (): void => handleDiff(["HEAD", missing], { "fail-on": "breaking-api,cycle" });
    expect(run).toThrow(UsageError);
    expect(run).toThrow(
      "unknown --fail-on gate: breaking-api, cycle (valid gates: cycles, breaking_api, dead_code, untested_hotspots)"
    );
  });
});
