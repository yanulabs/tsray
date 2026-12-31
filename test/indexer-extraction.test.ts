import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { TsReactIndexer } from "../src/index/indexer.js";
import { classApiSignature } from "../src/index/indexer/symbol-utils.js";
import { getDeadCode } from "../src/index/queries.js";
import type { IndexSnapshot, SymbolRecord } from "../src/index/types.js";

const workspaceFixture = fileURLToPath(new URL("./fixtures/workspace", import.meta.url));
const cleanup: string[] = [];

afterAll(() => {
  for (const file of cleanup) fs.rmSync(file, { recursive: true, force: true });
});

const REACT_SHIM = `declare namespace JSX {
  interface Element {}
  interface IntrinsicElements { div: Record<string, unknown>; }
}
declare module "react" {
  export interface ReactNode {}
  export interface ReactElement {}
  export interface Context<T> { Provider: (props: { value: T; children?: ReactNode }) => ReactElement; }
  export function createContext<T>(value: T): Context<T>;
  export function memo<T>(component: T): T;
  export function forwardRef<T>(render: T): T;
  export function lazy<T>(factory: () => Promise<{ default: T }>): T;
}
`;

function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-extraction-"));
  cleanup.push(root);
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "preserve",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["src"],
    })
  );
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return root;
}

function indexProject(root: string): IndexSnapshot {
  return new TsReactIndexer(root, { parallel: false }).buildIndex({ fullDiagnostics: true });
}

function findByFileAndName(
  snapshot: IndexSnapshot,
  file: string,
  name: string
): SymbolRecord | undefined {
  return [...snapshot.symbols.values()].find(
    (symbol) => symbol.file === file && symbol.name === name
  );
}

function findByName(snapshot: IndexSnapshot, name: string): SymbolRecord | undefined {
  return [...snapshot.symbols.values()].find((symbol) => symbol.name === name);
}

function hasEdge(
  snapshot: IndexSnapshot,
  fromId: string,
  toId: string,
  kind: string
): boolean {
  return snapshot.edges.some(
    (edge) => edge.fromId === fromId && edge.toId === toId && edge.kind === kind
  );
}

describe("indexer extraction fixes", () => {
  it("registers non-inline exported variables and destructured bindings (#74)", () => {
    const root = createProject({
      "src/a.ts": `const CONFIG = { timeout: 5000 };
const API_URL = "https://example.test";
const { ALPHA, BETA: renamed } = { ALPHA: 1, BETA: 2 };
let later: number;
export { API_URL };
export { ALPHA, renamed, later };
export default CONFIG;
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);

    const config = findByFileAndName(snapshot, "src/a.ts", "CONFIG");
    expect(config?.kind).toBe("variable");
    expect(config?.exported).toBe(true);
    expect(config?.defaultExport).toBe(true);

    const apiUrl = findByFileAndName(snapshot, "src/a.ts", "API_URL");
    expect(apiUrl?.kind).toBe("variable");
    expect(apiUrl?.exported).toBe(true);
    expect(apiUrl?.defaultExport).toBe(false);

    for (const name of ["ALPHA", "renamed", "later"]) {
      const symbol = findByFileAndName(snapshot, "src/a.ts", name);
      expect(symbol?.kind).toBe("variable");
      expect(symbol?.exported).toBe(true);
    }
    expect(snapshot.files.get("src/a.ts")?.exports).toBe(5);
  });

  it("records namespace property refs for all indexed kinds, tagged templates, and qualified type refs (#74)", () => {
    const root = createProject({
      "src/react-shim.d.ts": REACT_SHIM,
      "src/namespace.tsx": `import { createContext } from "react";

export interface Config { id: string }
export class Models { static kind = "model"; }
export enum Status { Active }
export const ThemeContext = createContext<string>("light");
export function useAuth(): boolean { return true; }
export function Home() { return <div />; }
export function sql(strings: TemplateStringsArray, ...values: unknown[]): string {
  return strings.join("");
}
`,
      "src/consumer.ts": `import * as Ns from "./namespace";

export function consume(config: Ns.Config): unknown[] {
  const query = Ns.sql\`select \${1}\`;
  return [config, Ns.Models, Ns.Status, Ns.ThemeContext, Ns.useAuth, Ns.Home, query];
}
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);
    const consume = findByFileAndName(snapshot, "src/consumer.ts", "consume");
    expect(consume).toBeDefined();

    const expected: Array<[string, string]> = [
      ["Config", "interface"],
      ["Models", "class"],
      ["Status", "enum"],
      ["ThemeContext", "context"],
      ["useAuth", "hook"],
      ["Home", "component"],
    ];
    for (const [name, kind] of expected) {
      const target = findByFileAndName(snapshot, "src/namespace.tsx", name);
      expect(target?.kind).toBe(kind);
      expect(hasEdge(snapshot, consume!.id, target!.id, "references")).toBe(true);
    }

    const sql = findByFileAndName(snapshot, "src/namespace.tsx", "sql");
    expect(sql?.kind).toBe("function");
    expect(hasEdge(snapshot, consume!.id, sql!.id, "calls")).toBe(true);
  });

  it("resolves cross-project property references and writable accessors in workspaces (#74)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-extraction-workspace-"));
    cleanup.push(root);
    fs.cpSync(workspaceFixture, root, { recursive: true });
    fs.writeFileSync(
      path.join(root, "packages/ui/src/extraction.tsx"),
      `import { createContext } from "react";

export const CONFIG = { timeout: 5000 };
export function helper() { return 1; }
export class Service { run(): number { return 1; } }
export class Box {
  private _v = 0;
  get value(): number { return this._v; }
  set value(next: number) { this._v = next; }
}
export enum Status { Active }
export interface User { id: string }
export function Widget() { return <div />; }
export function useThing() { return 1; }
export const ThemeContext = createContext<number>(0);
export function sql(strings: TemplateStringsArray, ...values: unknown[]): string {
  return strings[0] ?? "";
}
`
    );
    fs.appendFileSync(
      path.join(root, "packages/ui/src/index.ts"),
      '\nexport * from "./extraction";\n'
    );
    fs.writeFileSync(
      path.join(root, "packages/app/src/Cross.ts"),
      `import * as Lib from "@fixture/ui";

export function cross(user: Lib.User, box: Lib.Box, service: Lib.Service): number {
  box.value = 1;
  service.run();
  const read = box.value;
  const run = service.run;
  const cfg = Lib.CONFIG;
  const helper = Lib.helper;
  const widget = Lib.Widget;
  const hook = Lib.useThing;
  const context = Lib.ThemeContext;
  const status = Lib.Status;
  const model = Lib.Service;
  const tagged = Lib.sql\`hi\`;
  const button = Lib.Button;
  void read;
  void run;
  void cfg;
  void helper;
  void widget;
  void hook;
  void context;
  void status;
  void model;
  void tagged;
  void button;
  return user.id.length;
}
`
    );

    const snapshot = new TsReactIndexer(root, {
      workspace: true,
      parallel: false,
    }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const cross = findByFileAndName(snapshot, "packages/app/src/Cross.ts", "cross");
    expect(cross).toBeDefined();
    const ui = "packages/ui/src/extraction.tsx";

    const expected: Array<[string, string]> = [
      ["User", "interface"],
      ["Box", "class"],
      ["Service", "class"],
      ["CONFIG", "variable"],
      ["helper", "function"],
      ["Widget", "component"],
      ["useThing", "hook"],
      ["ThemeContext", "context"],
      ["Status", "enum"],
    ];
    for (const [name, kind] of expected) {
      const target = findByFileAndName(snapshot, ui, name);
      expect(target?.kind).toBe(kind);
      expect(hasEdge(snapshot, cross!.id, target!.id, "references")).toBe(true);
    }

    const run = findByFileAndName(snapshot, ui, "run");
    expect(hasEdge(snapshot, cross!.id, run!.id, "calls")).toBe(true);
    expect(hasEdge(snapshot, cross!.id, run!.id, "references")).toBe(true);

    const setter = findByFileAndName(snapshot, ui, "set:value");
    const getter = findByFileAndName(snapshot, ui, "value");
    expect(setter).toBeDefined();
    expect(getter).toBeDefined();
    expect(hasEdge(snapshot, cross!.id, setter!.id, "references")).toBe(true);
    expect(hasEdge(snapshot, cross!.id, getter!.id, "references")).toBe(true);

    const sql = findByFileAndName(snapshot, ui, "sql");
    expect(hasEdge(snapshot, cross!.id, sql!.id, "calls")).toBe(true);

    const button = findByFileAndName(snapshot, "packages/ui/src/Button.tsx", "Button");
    expect(button?.kind).toBe("component");
    expect(hasEdge(snapshot, cross!.id, button!.id, "references")).toBe(true);
  });

  it("only classifies lazy/memo/forwardRef/createContext as React when they originate from React (#74)", () => {
    const root = createProject({
      "src/react-shim.d.ts": REACT_SHIM,
      "src/custom.ts": `function lazy<T>(factory: () => T): { value: T } { return { value: factory() }; }
function memo<T>(value: T): { wrapped: T } { return { wrapped: value }; }
function forwardRef<T>(value: T): { ref: T } { return { ref: value }; }
function createContext<T>(value: T): { current: T } { return { current: value }; }

export const LazyThing = lazy(() => 1);
export const MemoThing = memo(() => 2);
export const ForwardThing = forwardRef(() => 3);
export const CustomContext = createContext(0);
`,
      "src/react.tsx": `import { createContext, forwardRef, lazy, memo } from "react";

export const RealContext = createContext<number>(0);
export const RealMemo = memo(function RealMemo() { return <div />; });
export const RealForward = forwardRef(function RealForward() { return <div />; });
export const RealLazy = lazy(() => import("./other"));
`,
      "src/other.tsx": `export default function Other() { return <div />; }\n`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);

    for (const name of ["LazyThing", "MemoThing", "ForwardThing", "CustomContext"]) {
      expect(findByFileAndName(snapshot, "src/custom.ts", name)?.kind).toBe("variable");
    }
    expect(findByFileAndName(snapshot, "src/react.tsx", "RealContext")?.kind).toBe("context");
    expect(findByFileAndName(snapshot, "src/react.tsx", "RealMemo")?.kind).toBe("component");
    expect(findByFileAndName(snapshot, "src/react.tsx", "RealForward")?.kind).toBe("component");
    expect(findByFileAndName(snapshot, "src/react.tsx", "RealLazy")?.kind).toBe("component");
  });

  it("targets setter symbols for writes and formats setters in class signatures (#74)", () => {
    const boxSource = `export class Box {
  private _v = 0;
  get value(): number { return this._v; }
  set value(next: number) { this._v = next; }
}
`;
    const root = createProject({
      "src/box.ts": boxSource,
      "src/index.ts": `import { Box } from "./box";
export function writeBox(box: Box): void {
  box.value = 1;
}
export function compoundBox(box: Box): number {
  box.value += 1;
  box.value++;
  return box.value;
}
export function readBox(box: Box): number {
  return box.value;
}
export function useBoth(): number {
  const box = new Box();
  writeBox(box);
  return readBox(box);
}
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);
    const getter = findByFileAndName(snapshot, "src/box.ts", "value");
    const setter = findByFileAndName(snapshot, "src/box.ts", "set:value");
    const writeBox = findByFileAndName(snapshot, "src/index.ts", "writeBox");
    const compoundBox = findByFileAndName(snapshot, "src/index.ts", "compoundBox");
    const readBox = findByFileAndName(snapshot, "src/index.ts", "readBox");
    expect(getter).toBeDefined();
    expect(setter).toBeDefined();

    expect(hasEdge(snapshot, writeBox!.id, setter!.id, "references")).toBe(true);
    expect(hasEdge(snapshot, writeBox!.id, getter!.id, "references")).toBe(false);
    expect(hasEdge(snapshot, compoundBox!.id, setter!.id, "references")).toBe(true);
    expect(hasEdge(snapshot, compoundBox!.id, getter!.id, "references")).toBe(true);
    expect(hasEdge(snapshot, readBox!.id, getter!.id, "references")).toBe(true);
    expect(hasEdge(snapshot, readBox!.id, setter!.id, "references")).toBe(false);

    const dead = getDeadCode(snapshot, true).map((symbol) => symbol.name);
    expect(dead).not.toContain("set:value");
    expect(dead).not.toContain("value");

    const sourceFile = ts.createSourceFile(
      "box.ts",
      boxSource,
      ts.ScriptTarget.Latest,
      true
    );
    const classDeclaration = sourceFile.statements.find(ts.isClassDeclaration);
    expect(classDeclaration).toBeDefined();
    const signature = classApiSignature(classDeclaration!, sourceFile);
    expect(signature).toContain("get value(): number");
    expect(signature).toContain("set value(next: number)");
    expect(signature).not.toContain("get value(next: number)");
  });

  it("keeps helpers called from module-level assigned function expressions alive (#60)", () => {
    const root = createProject({
      "src/index.ts": `import "./warn";
export function main(): number {
  return 1;
}
`,
      "src/warn.ts": `declare const process: {
  emitWarning: (warning: string | Error, ...args: unknown[]) => void;
};
function warningType(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  return undefined;
}
process.emitWarning = function emitWarningWithoutSqliteExperimental(
  warning: string | Error,
  ...args: unknown[]
): void {
  if (warningType(args) === "ExperimentalWarning") return;
  void warning;
} as typeof process.emitWarning;
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);
    const warningType = findByFileAndName(snapshot, "src/warn.ts", "warningType");
    expect(warningType).toBeDefined();
    expect(
      snapshot.edges.some(
        (edge) =>
          edge.fromId === "file:src/index.ts" &&
          edge.toId === warningType!.id &&
          edge.kind === "calls"
      )
    ).toBe(true);
    expect(getDeadCode(snapshot, false).map((symbol) => symbol.id)).not.toContain(
      warningType!.id
    );
    expect(findByName(snapshot, "main")).toBeDefined();
  });

  it("propagates module-scope reachability through multi-hop imports (#60)", () => {
    const root = createProject({
      "src/index.ts": `import "./middle";
export function main(): number {
  return 1;
}
`,
      "src/middle.ts": `import "./leaf";
export const middleValue = 1;
`,
      "src/leaf.ts": `declare const process: {
  emitWarning: (warning: string | Error, ...args: unknown[]) => void;
};
function leafHelper(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  return undefined;
}
process.emitWarning = function emitWarningWithoutSqliteExperimental(
  warning: string | Error,
  ...args: unknown[]
): void {
  if (leafHelper(args) === "ExperimentalWarning") return;
  void warning;
} as typeof process.emitWarning;
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);
    const helper = findByFileAndName(snapshot, "src/leaf.ts", "leafHelper");
    expect(helper).toBeDefined();
    expect(
      snapshot.edges.some(
        (edge) =>
          edge.fromId === "file:src/index.ts" &&
          edge.toId === helper!.id &&
          edge.kind === "calls"
      )
    ).toBe(true);
    expect(getDeadCode(snapshot, false).map((symbol) => symbol.id)).not.toContain(helper!.id);
  });

  it("propagates module-scope references across workspace project imports (#60)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-extraction-cross-project-"));
    cleanup.push(root);
    fs.cpSync(workspaceFixture, root, { recursive: true });
    const appManifestPath = path.join(root, "packages/app/package.json");
    const appManifest = JSON.parse(fs.readFileSync(appManifestPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(
      appManifestPath,
      JSON.stringify({ ...appManifest, main: "./src/index.ts" })
    );
    fs.writeFileSync(
      path.join(root, "packages/app/src/index.ts"),
      `import "@fixture/ui";

export function appMain(): number {
  return 1;
}
`
    );
    fs.writeFileSync(
      path.join(root, "packages/ui/src/index.ts"),
      `export { Button } from "./Button";
export type { ButtonProps } from "./Button";

declare const process: {
  emitWarning: (warning: string | Error, ...args: unknown[]) => void;
};
function crossProjectHelper(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  return undefined;
}
process.emitWarning = function emitWarningWithoutSqliteExperimental(
  warning: string | Error,
  ...args: unknown[]
): void {
  if (crossProjectHelper(args) === "ExperimentalWarning") return;
  void warning;
} as typeof process.emitWarning;
`
    );
    const snapshot = new TsReactIndexer(root, {
      workspace: true,
      parallel: false,
    }).buildIndex({ fullDiagnostics: true });
    expect(snapshot.prodErrors).toEqual([]);
    const helper = findByFileAndName(
      snapshot,
      "packages/ui/src/index.ts",
      "crossProjectHelper"
    );
    expect(helper).toBeDefined();
    expect(
      snapshot.edges.some(
        (edge) =>
          edge.fromId === "file:packages/app/src/index.ts" &&
          edge.toId === helper!.id &&
          edge.kind === "calls"
      )
    ).toBe(true);
    expect(getDeadCode(snapshot, false).map((symbol) => symbol.id)).not.toContain(helper!.id);
  });

  it("does not resolve destructured parameters or locals to top-level symbols (#74)", () => {
    const root = createProject({
      "src/shadow.ts": `export interface Props { Foo: string; }
export const Foo = "top";
export function Parameter({ Foo }: Props): string { return Foo; }
export function Local(input: Props): string {
  const { Foo } = input;
  return Foo;
}
`,
    });
    const snapshot = indexProject(root);
    expect(snapshot.prodErrors).toEqual([]);
    const topFoo = findByFileAndName(snapshot, "src/shadow.ts", "Foo")!;
    for (const fnName of ["Parameter", "Local"]) {
      const fn = findByFileAndName(snapshot, "src/shadow.ts", fnName)!;
      expect(
        snapshot.edges.some(
          (edge) =>
            edge.fromId === fn.id &&
            edge.toId === topFoo.id &&
            edge.kind === "references"
        )
      ).toBe(false);
    }
  });
});
