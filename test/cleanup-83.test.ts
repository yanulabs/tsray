import { describe, expect, it } from "vitest";
import { MCP_TARGETS } from "../src/integration/config.js";
import {
  SKILL_TARGETS,
  skillTargetFromToken,
  targetFromToken,
} from "../src/integration/clients.js";

describe("#83 integration target token mapping", () => {
  it("derives numeric and named target tokens from the target lists", () => {
    MCP_TARGETS.forEach((target, index) => {
      expect(targetFromToken(String(index + 1))).toBe(target);
      expect(targetFromToken(target)).toBe(target);
    });
    SKILL_TARGETS.forEach((target, index) => {
      expect(skillTargetFromToken(String(index + 1))).toBe(target);
      expect(skillTargetFromToken(target)).toBe(target);
    });

    expect(targetFromToken("7")).toBe("agents");
    expect(skillTargetFromToken("6")).toBe("agents");
    expect(skillTargetFromToken("7")).toBeNull();
    expect(skillTargetFromToken("antigravity")).toBeNull();
    for (const token of ["", "0", "8", "01", "1x", "-1"]) {
      expect(targetFromToken(token)).toBeNull();
      expect(skillTargetFromToken(token)).toBeNull();
    }
  });
});
