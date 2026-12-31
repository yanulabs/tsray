import { describe, expect, it } from "vitest";
import { calculateWorkerCount, combineAvailableMemory } from "../src/util/memory.js";

const GB = 1024 ** 3;

describe("memory-aware worker sizing", () => {
  it("reserves CI headroom across memory budgets", () => {
    expect(calculateWorkerCount(4 * GB, 56)).toBe(2);
    expect(calculateWorkerCount(7 * GB, 56)).toBe(5);
    expect(calculateWorkerCount(8 * GB, 56)).toBe(6);
    expect(calculateWorkerCount(16 * GB, 56)).toBe(8);
    expect(calculateWorkerCount(32 * GB, 56)).toBe(8);
  });

  it("caps large hosts at eight workers", () => {
    expect(calculateWorkerCount(34 * GB, 56)).toBe(8);
  });

  it("never selects zero workers and respects project count", () => {
    expect(calculateWorkerCount(GB, 56)).toBe(1);
    expect(calculateWorkerCount(34 * GB, 2)).toBe(2);
  });

  it("honors TSRAY_WORKERS as an explicit override", () => {
    expect(calculateWorkerCount(7 * GB, 56, 2)).toBe(2);
    expect(calculateWorkerCount(7 * GB, 56, 12)).toBe(12);
  });

  it("scales Linux container headroom to the container limit", () => {
    expect(combineAvailableMemory(8 * GB, { platform: "linux", containerBytes: 1 * GB })).toBe(
      1 * GB - 1 * GB * 0.05
    );
    expect(
      combineAvailableMemory(128 * GB, { platform: "linux", containerBytes: 4 * GB })
    ).toBe(4 * GB - 4 * GB * 0.05);
    expect(combineAvailableMemory(8 * GB, { platform: "linux", containerBytes: 16 * GB })).toBe(
      8 * GB - 8 * GB * 0.05
    );
  });
});
