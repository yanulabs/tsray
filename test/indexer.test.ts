import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { getDeadCode, getHotspots, getModuleSummaries, getSymbolMatches } from "../src/index/queries.js";
import type { IndexSnapshot } from "../src/index/types.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const cleanup: string[] = [];

afterAll(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
});

let cached: { indexer: TsReactIndexer; snapshot: IndexSnapshot } | null = null;

function indexed(): { indexer: TsReactIndexer; snapshot: IndexSnapshot } {
  if (!cached) {
    const indexer = new TsReactIndexer(fixture);
    cached = { indexer, snapshot: indexer.buildIndex({ fullDiagnostics: true }) };
  }
  return cached;
}

function symbol(name: string) {
  const found = [...indexed().snapshot.symbols.values()].find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing symbol ${name}`);
  return found;
}

function hasEdge(from: string, to: string, kind: string): boolean {
  return indexed().snapshot.edges.some(
    (edge) => edge.fromId === from && edge.toId === to && edge.kind === kind
  );
}

describe("TypeScript/React indexer", () => {
  it("resolves the project and indexes without production errors", () => {
    const { snapshot } = indexed();
    expect(snapshot.projectId).toBe("fixture-react-app");
    expect(snapshot.tsconfigPath).toBe("tsconfig.json");
    expect(snapshot.prodErrors).toEqual([]);
    expect(snapshot.warnings).toEqual([]);
    expect(snapshot.filesCount).toBe(7);
    expect(snapshot.symbols.size).toBe(12);
    expect(snapshot.modules.sort()).toEqual(["components", "root"]);
  });

  it("classifies React components, hooks, contexts, and types", () => {
    expect(symbol("App").kind).toBe("component");
    expect(symbol("Button").kind).toBe("component");
    expect(symbol("Button").propsType).toBe("ButtonProps");
    expect(symbol("MemoButton").kind).toBe("component");
    expect(symbol("ThemeProvider").kind).toBe("component");
    expect(symbol("useTheme").kind).toBe("hook");
    expect(symbol("ThemeContext").kind).toBe("context");
    expect(symbol("ButtonProps").kind).toBe("interface");
    expect(symbol("Theme").kind).toBe("interface");
  });

  it("unwraps barrel re-exports instead of collapsing onto index.ts", () => {
    const { snapshot } = indexed();
    const barrelSymbols = [...snapshot.symbols.values()].filter(
      (candidate) => candidate.file === "src/components/index.ts"
    );
    expect(barrelSymbols).toEqual([]);

    const app = symbol("App");
    const button = symbol("Button");
    expect(hasEdge(app.id, button.id, "renders")).toBe(true);
    expect(
      snapshot.edges.some(
        (edge) => edge.fromId === "file:src/App.tsx" && edge.toId === button.id && edge.kind === "imports"
      )
    ).toBe(true);
    expect(snapshot.fileImports.some((edge) => edge.fromFile === "src/App.tsx" && edge.toFile === "src/components/index.ts")).toBe(
      true
    );
  });

  it("extracts React render, hook, context, and wrapper edges", () => {
    const app = symbol("App");
    const button = symbol("Button");
    const memoButton = symbol("MemoButton");
    const themeProvider = symbol("ThemeProvider");
    const themeContext = symbol("ThemeContext");
    const useTheme = symbol("useTheme");

    expect(hasEdge(app.id, button.id, "renders")).toBe(true);
    expect(hasEdge(app.id, themeProvider.id, "renders")).toBe(true);
    expect(hasEdge(app.id, useTheme.id, "uses_hook")).toBe(true);
    expect(hasEdge(themeProvider.id, themeContext.id, "provides_context")).toBe(true);
    expect(hasEdge(useTheme.id, themeContext.id, "consumes_context")).toBe(true);
    expect(hasEdge(memoButton.id, button.id, "wraps")).toBe(true);
  });

  it("marks framework entrypoints and avoids false-positive dead code", () => {
    const { snapshot } = indexed();
    expect(symbol("App").isEntrypoint).toBe(true);
    expect(symbol("Button").isEntrypoint).toBe(false);
    expect(getDeadCode(snapshot, false)).toEqual([]);
    const allDead = getDeadCode(snapshot, true).map((candidate) => candidate.name);
    expect(allDead).toContain("localHelper");
    expect(allDead).toContain("deadRoot");
    expect(allDead).toContain("add");
  });

  it("computes module summaries and hotspots", () => {
    const { snapshot } = indexed();
    const modules = getModuleSummaries(snapshot);
    const root = modules.find((module) => module.name === "root");
    const components = modules.find((module) => module.name === "components");
    expect(root?.components).toBe(2);
    expect(components?.components).toBe(2);
    expect(components?.fanIn).toBe(1);
    expect(getHotspots(snapshot, 5)).toHaveLength(5);
    expect(getSymbolMatches(snapshot, "Button").map((candidate) => candidate.name)).toContain("Button");
  });

  it("keeps graph digests stable across checkout locations for inferred import types", () => {
    const roots = [
      fs.mkdtempSync(path.join(os.tmpdir(), "tsray-stable-a-")),
      fs.mkdtempSync(path.join(os.tmpdir(), "tsray-stable-b-")),
    ];
    cleanup.push(...roots);
    for (const root of roots) {
      fs.cpSync(fixture, root, { recursive: true });
      fs.writeFileSync(path.join(root, "src/updates.ts"), "export const update = { version: 1 };\n");
      fs.writeFileSync(
        path.join(root, "src/dynamic.ts"),
        'export async function loadUpdates() {\n  const updates = await import("./updates");\n  return { updates };\n}\n'
      );
    }

    const snapshots = roots.map((root) =>
      new TsReactIndexer(root, { parallel: false }).buildIndex({ fullDiagnostics: true })
    );
    const loadUpdates = snapshots.map((snapshot) =>
      [...snapshot.symbols.values()].find((candidate) => candidate.name === "loadUpdates")!
    );
    expect(snapshots[0]?.graphDigest).toBe(snapshots[1]?.graphDigest);
    expect(loadUpdates[0]?.signature).not.toContain(roots[0]!);
    expect(loadUpdates[0]?.signature).not.toContain(roots[1]!);
    expect(loadUpdates[0]?.signature).toBe(loadUpdates[1]?.signature);
  });

  it("rebuilds incrementally after a file change and indexes new files", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-incremental-"));
    cleanup.push(temporary);
    fs.cpSync(fixture, temporary, { recursive: true });

    const indexer = new TsReactIndexer(temporary);
    const before = indexer.buildIndex({ fullDiagnostics: true });
    const beforeApp = [...before.symbols.values()].find((candidate) => candidate.name === "App")!;

    const appPath = path.join(temporary, "src/App.tsx");
    fs.writeFileSync(
      appPath,
      fs.readFileSync(appPath, "utf8").replace("label={theme.name}", 'label={`${theme.name}!`}')
    );
    const extraPath = path.join(temporary, "src/Extra.tsx");
    fs.writeFileSync(extraPath, "export function Extra() {\n  return <div>extra</div>;\n}\n");
    const mainPath = path.join(temporary, "src/main.tsx");
    fs.writeFileSync(
      mainPath,
      `import { add } from "./utils";\n${fs.readFileSync(mainPath, "utf8")}\nadd(1, 2);\n`
    );

    indexer.notifyFilesChanged([appPath, extraPath, mainPath]);
    const after = indexer.buildIndex({ fullDiagnostics: false });
    const afterApp = [...after.symbols.values()].find((candidate) => candidate.name === "App")!;
    const extra = [...after.symbols.values()].find((candidate) => candidate.name === "Extra");

    expect(after.prodErrors).toEqual([]);
    expect(afterApp.selfHash).not.toBe(beforeApp.selfHash);
    expect(extra?.kind).toBe("component");
    // Module-level calls in an entrypoint must keep imported symbols alive even
    // when auditing exported code.
    expect(getDeadCode(after, true).some((symbol) => symbol.name === "add")).toBe(false);

    // Add a real cross-module cycle and verify that the incremental program
    // reports it from resolved imports rather than syntax guesses.
    fs.mkdirSync(path.join(temporary, "src/features/a"), { recursive: true });
    fs.mkdirSync(path.join(temporary, "src/features/b"), { recursive: true });
    const aPath = path.join(temporary, "src/features/a/index.ts");
    const bPath = path.join(temporary, "src/features/b/index.ts");
    fs.writeFileSync(aPath, 'import { b } from "../b";\nexport function a(): number {\n  return b();\n}\n');
    fs.writeFileSync(bPath, 'import { a } from "../a";\nexport function b(): number {\n  return a();\n}\n');
    indexer.notifyFilesChanged([aPath, bPath]);
    const cyclic = indexer.buildIndex({ fullDiagnostics: false });
    expect(cyclic.prodErrors).toEqual([]);
    expect(
      cyclic.moduleCycles.some(
        (cycle) => cycle.includes("features/a") && cycle.includes("features/b")
      )
    ).toBe(true);
  });

  it("avoids dead-code false positives for module-level references and interface implementations", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-deadcode-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "src/provider.ts"),
      `type FieldKey = "a" | "b";
const KEYS: FieldKey[] = ["a", "b"];

export interface Store {
  read(): string[];
}

export class MemoryStore implements Store {
  constructor(private readonly prefix: string) {}
  read(): string[] {
    return KEYS.map((k) => this.prefix + k);
  }
  unusedMethod(): number {
    return 42;
  }
}
`
    );
    fs.writeFileSync(
      path.join(temporary, "src/index.ts"),
      `import { MemoryStore, type Store } from "./provider";
export function run(): string[] {
  const store: Store = new MemoryStore("p:");
  return store.read();
}
`
    );

    const snapshot = new TsReactIndexer(temporary, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    expect(getDeadCode(snapshot, false).map((s) => s.name)).toEqual([]);

    const deadExported = getDeadCode(snapshot, true).map((s) => s.name);
    expect(deadExported).not.toContain("FieldKey");
    expect(deadExported).not.toContain("read");
    expect(deadExported).not.toContain("constructor");
    expect(deadExported).toContain("unusedMethod");
  });

  it("emits references edges for getter property accesses", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-getter-edges-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "src/capture.ts"),
      `export class Capture {
  private total = 0;
  append(text: string): void {
    this.total += text.length;
  }
  get chars(): number {
    return this.total;
  }
  get isTruncated(): boolean {
    return this.total > 100;
  }
}
`
    );
    fs.writeFileSync(
      path.join(temporary, "src/index.ts"),
      `import { Capture } from "./capture";
export function run(): string {
  const capture = new Capture();
  capture.append("hello");
  return \`\${capture.chars}:\${capture.isTruncated}\`;
}
`
    );

    const snapshot = new TsReactIndexer(temporary, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const byName = (name: string) =>
      [...snapshot.symbols.values()].find((candidate) => candidate.name === name && candidate.file.endsWith("capture.ts"))!;
    const run = [...snapshot.symbols.values()].find((candidate) => candidate.name === "run")!;
    for (const name of ["chars", "isTruncated"]) {
      expect(
        snapshot.edges.some(
          (edge) => edge.fromId === run.id && edge.toId === byName(name).id && edge.kind === "references"
        )
      ).toBe(true);
    }
    const dead = getDeadCode(snapshot, false).map((s) => s.name);
    expect(dead).not.toContain("chars");
    expect(dead).not.toContain("isTruncated");
  });

  it("does not emit property-access references to the containing type for unindexed fields", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-pa-precision-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "src/opts.ts"),
      `export interface Opts {
  readonly label: string;
}
export function labelOf(
  opts: Opts
): string {
  return opts.label;
}
`
    );
    fs.writeFileSync(
      path.join(temporary, "src/index.ts"),
      `export { labelOf } from "./opts";
`
    );

    const snapshot = new TsReactIndexer(temporary, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const opts = [...snapshot.symbols.values()].find((candidate) => candidate.name === "Opts")!;
    const labelOf = [...snapshot.symbols.values()].find((candidate) => candidate.name === "labelOf")!;
    const edges = snapshot.edges.filter(
      (edge) => edge.fromId === labelOf.id && edge.toId === opts.id && edge.kind === "references"
    );
    // Only the type annotation (`opts: Opts`) is a genuine reference; the
    // `opts.label` read must not add a second edge to the containing type.
    expect(edges).toHaveLength(1);
  });

  it("does not emit React context or render edges for non-React .use() or .createElement()", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-react-edges-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", jsx: "react-jsx", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "src/app.ts"),
      `export function authMiddleware() { return true; }
export const tagConst = "div";
interface AppRouter { use(fn: () => boolean): void; }
interface FakeDom { createElement(tag: string): unknown; }
export function wire(app: AppRouter, document: FakeDom) {
  app.use(authMiddleware);
  return document.createElement(tagConst);
}
`
    );

    const snapshot = new TsReactIndexer(temporary, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    expect(snapshot.edges.some((edge) => edge.kind === "consumes_context")).toBe(false);
    expect(snapshot.edges.some((edge) => edge.kind === "renders")).toBe(false);
  });

  it("indexes class arrow properties, accessors, constructors, destructured exports, factories, and overload signatures", () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-symbols-"));
    cleanup.push(temporary);
    fs.mkdirSync(path.join(temporary, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(temporary, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", jsx: "preserve", strict: true }, include: ["src"] })
    );
    fs.writeFileSync(
      path.join(temporary, "src/react-shim.d.ts"),
      `declare module "react" {
  export type ReactNode = string | number | null | undefined;
  export interface Context<T> { Provider: (props: { value: T; children?: ReactNode }) => ReactNode; }
  export function createContext<T>(value: T): Context<T>;
}
declare namespace JSX {
  type Element = string;
  interface IntrinsicElements { div: Record<string, unknown>; }
}
`
    );
    fs.writeFileSync(
      path.join(temporary, "src/features.tsx"),
      `import { createContext, type ReactNode } from "react";

export function parse(input: string): number;
export function parse(input: number): string;
export function parse(input: string | number): string | number {
  return typeof input === "string" ? input.length : String(input);
}

export class Widget {
  private _value = 0;
  constructor(initial: number) {
    this._value = initial;
  }
  get value(): number {
    return this._value;
  }
  set value(next: number) {
    this._value = next;
  }
  handleClick = (delta: number): number => {
    return this._value + delta;
  };
}

function makeBundle() {
  const Ctx = createContext<number>(0);
  const useCount = (): number => 1;
  const Badge = (): ReactNode => <div>ok</div>;
  return { Ctx, useCount, Badge, version: 1 };
}

export const { Ctx, useCount, Badge, version } = makeBundle();

function withWrapper<P>(fn: (props: P) => ReactNode): (props: P) => ReactNode {
  return fn;
}
const StyledCard = withWrapper((): ReactNode => <div>card</div>);
export const cardRef = StyledCard;
`
    );

    const snapshot = new TsReactIndexer(temporary, { parallel: false }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const byName = (name: string) =>
      [...snapshot.symbols.values()].find((s) => s.name === name);

    const parseSym = byName("parse");
    expect(parseSym?.signature).toContain("input: string");
    expect(parseSym?.signature).toContain("input: number");

    expect(byName("constructor")?.kind).toBe("method");
    expect(byName("value")?.kind).toBe("method");
    expect(byName("set:value")?.kind).toBe("method");
    expect(byName("handleClick")?.kind).toBe("method");

    expect(byName("Ctx")?.kind).toBe("context");
    expect(byName("useCount")?.kind).toBe("hook");
    expect(byName("Badge")?.kind).toBe("component");
    expect(byName("version")?.kind).toBe("variable");
    expect(byName("StyledCard")?.kind).toBe("component");
  });
});
