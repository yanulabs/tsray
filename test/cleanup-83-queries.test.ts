import { describe, expect, it } from "vitest";
import { isTestPath } from "../src/index/queries/graph-index.js";
import { TEST_FILE_RE } from "../src/util/glob.js";

describe("#83 shared test path detection", () => {
  it("reuses TEST_FILE_RE for graph test paths", () => {
    const paths = [
      "src/App.test.ts",
      "src/App.spec.tsx",
      "src/App.stories.mjs",
      "src/__tests__/helper.ts",
      "src/__mocks__/api.ts",
      "test/unit.ts",
      "tests/e2e.ts",
      "src/test-utils.ts",
      "src/contest/foo.ts",
      "src/App.test.mdx",
      "src/App.ts",
    ];
    for (const file of paths) {
      expect(isTestPath(file)).toBe(TEST_FILE_RE.test(file));
    }
    expect(paths.filter(isTestPath)).toEqual([
      "src/App.test.ts",
      "src/App.spec.tsx",
      "src/App.stories.mjs",
      "src/__tests__/helper.ts",
      "src/__mocks__/api.ts",
      "test/unit.ts",
      "tests/e2e.ts",
    ]);
  });
});
