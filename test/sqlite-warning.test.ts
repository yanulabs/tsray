import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SQLITE_MESSAGE =
  "SQLite is an experimental feature and might change at any time";

describe("sqlite warning filter", () => {
  const realEmitWarning = process.emitWarning;
  let underlying: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    underlying = vi.fn();
    process.emitWarning = underlying as unknown as typeof process.emitWarning;
    vi.resetModules();
    await import("../src/util/sqlite-warning.js");
  });

  afterEach(() => {
    process.emitWarning = realEmitWarning;
  });

  it("drops the node:sqlite ExperimentalWarning (string type)", () => {
    process.emitWarning(SQLITE_MESSAGE, "ExperimentalWarning");
    expect(underlying).not.toHaveBeenCalled();
  });

  it("drops the node:sqlite ExperimentalWarning (options type, Error input)", () => {
    process.emitWarning(SQLITE_MESSAGE, { type: "ExperimentalWarning" });
    process.emitWarning(new Error(SQLITE_MESSAGE), "ExperimentalWarning");
    expect(underlying).not.toHaveBeenCalled();
  });

  it("passes through unrelated experimental warnings", () => {
    process.emitWarning("Other feature is experimental", "ExperimentalWarning");
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("passes through non-experimental warnings, even mentioning SQLite", () => {
    process.emitWarning("deprecated", "DeprecationWarning");
    process.emitWarning(SQLITE_MESSAGE, "CustomWarning");
    expect(underlying).toHaveBeenCalledTimes(2);
  });
});
