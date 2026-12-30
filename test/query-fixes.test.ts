import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { getDeadCode, getHotspots } from "../src/index/queries.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-query-fixes-"));
  cleanup.push(root);
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "query-fixes-fixture" })
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        strict: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

describe("query-layer fixes (#79, #80)", () => {
  it("ignores unused type-only test imports when seeding test reachability", () => {
    const root = createProject({
      "src/helper.ts": `export function compute(n: number): number {
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) {
      total += i;
    } else {
      total -= i;
    }
  }
  return total;
}

export function unusedHelper(): number {
  return 1;
}
`,
      "src/helper.test.ts": `import type { unusedHelper } from "./helper";
import { compute } from "./helper";

export function placeholder(): number {
  return compute(1);
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const unusedHelper = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "unusedHelper"
    )!;
    const compute = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "compute"
    )!;
    expect(
      snapshot.edges.some(
        (edge) =>
          edge.kind === "imports" &&
          edge.toId === unusedHelper.id &&
          edge.file === "src/helper.test.ts"
      )
    ).toBe(true);

    const hotspots = getHotspots(snapshot, 100);
    const unusedHotspot = hotspots.find((hotspot) => hotspot.id === unusedHelper.id)!;
    const computeHotspot = hotspots.find((hotspot) => hotspot.id === compute.id)!;
    expect(unusedHotspot.testReachable).toBe(false);
    expect(unusedHotspot.riskScore).toBeCloseTo(
      Number((unusedHelper.complexity * 1.8).toFixed(2))
    );
    expect(computeHotspot.testReachable).toBe(true);
  });

  it("keeps grandparent class overrides alive in dead-code analysis", () => {
    const root = createProject({
      "src/classes.ts": `export class Base {
  overrideMe(): number {
    return 1;
  }
}

export class Mid extends Base {}

export class Leaf extends Mid {
  overrideMe(): number {
    return 2;
  }
}
`,
      "src/index.ts": `import { Leaf } from "./classes";

export function makeLeaf(): Leaf {
  return new Leaf();
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const leaf = [...snapshot.symbols.values()].find((symbol) => symbol.name === "Leaf")!;
    const leafOverride = [...snapshot.symbols.values()].find(
      (symbol) => symbol.parentId === leaf.id && symbol.name === "overrideMe"
    )!;
    expect(leafOverride).toBeDefined();
    const dead = getDeadCode(snapshot, true);
    expect(dead.some((symbol) => symbol.id === leafOverride.id)).toBe(false);
  });

  it("reads full interface source for members beyond the truncated preview", () => {
    const fieldCount = 260;
    const interfaceFields = Array.from(
      { length: fieldCount },
      (_, index) => `  field${String(index).padStart(3, "0")}: string;`
    ).join("\n");
    const classFields = Array.from(
      { length: fieldCount },
      (_, index) => `  field${String(index).padStart(3, "0")} = "";`
    ).join("\n");
    const root = createProject({
      "src/huge.ts": `export interface Huge {
${interfaceFields}
  lateMethod(): string;
}

export class Impl implements Huge {
${classFields}
  lateMethod(): string {
    return "ok";
  }
}
`,
      "src/index.ts": `import { Impl } from "./huge";

export function makeImpl(): Impl {
  return new Impl();
}
`,
    });
    const snapshot = new TsReactIndexer(root, { parallel: false }).buildIndex({
      fullDiagnostics: true,
    });
    const huge = [...snapshot.symbols.values()].find((symbol) => symbol.name === "Huge")!;
    const implSymbol = [...snapshot.symbols.values()].find(
      (symbol) => symbol.name === "Impl"
    )!;
    const lateMethod = [...snapshot.symbols.values()].find(
      (symbol) => symbol.parentId === implSymbol.id && symbol.name === "lateMethod"
    )!;
    expect(huge.sourcePreview).not.toContain("lateMethod");
    expect(lateMethod).toBeDefined();
    const dead = getDeadCode(snapshot, true);
    expect(dead.some((symbol) => symbol.id === lateMethod.id)).toBe(false);
  });

});
