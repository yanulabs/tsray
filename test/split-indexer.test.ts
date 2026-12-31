import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/util/paths.js";
import type { EdgeRecord, FileImportEdge, FileRecord, SymbolRecord } from "../src/index/types.js";
import type { PendingWrap } from "../src/index/indexer/types.js";
import {
  createEdgeCollector,
  createFileImportCollector,
  createModuleResolver,
  createSymbolTargetResolver,
} from "../src/index/indexer/project-edge-collector.js";
import {
  addModuleStatementEdges,
  handleCallReference,
  handleClassHeritageReference,
  handleIdentifierReference,
  handleJsxTagReference,
  handlePropertyAccessReference,
  handleQualifiedNameReference,
  handleTaggedTemplateReference,
} from "../src/index/indexer/project-edge-visitor.js";
import type { ReferenceEdgeState } from "../src/index/indexer/project-edge-visitor.js";
import {
  addWrapperEdges,
  propagateModuleScopeReferenceEdges,
} from "../src/index/indexer/project-edge-propagation.js";

const cleanup: string[] = [];
afterAll(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
});

interface RecordedEdge {
  fromId: string;
  toId: string;
  kind: string;
  relative: string;
  line: number;
  via?: string;
}

function parseTsx(
  text: string,
  fileName = "/virtual/sample.tsx"
): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
}

function findNodes<T extends ts.Node>(
  sourceFile: ts.SourceFile,
  predicate: (node: ts.Node) => node is T
): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node): void => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function symbol(kind: SymbolRecord["kind"]): SymbolRecord {
  return { kind } as SymbolRecord;
}

function createReferenceState(
  sourceFile: ts.SourceFile,
  overrides: Partial<ReferenceEdgeState> = {}
): {
  state: ReferenceEdgeState;
  edges: RecordedEdge[];
  skipped: Set<ts.Node>;
  symbols: Map<string, SymbolRecord>;
} {
  const edges: RecordedEdge[] = [];
  const skipped = new Set<ts.Node>();
  const symbols = new Map<string, SymbolRecord>();
  const state: ReferenceEdgeState = {
    sourceFile,
    relative: "src/sample.tsx",
    checker: {} as ts.TypeChecker,
    symbols,
    declToId: new Map(),
    skipReferenceNodes: skipped,
    addEdge: (fromId, toId, kind, relative, line, via) => {
      edges.push({ fromId, toId, kind, relative, line, ...(via ? { via } : {}) });
    },
    resolveDeclarationTarget: () => null,
    isDirectIndexedSymbol: () => true,
    resolveDynamicImport: () => null,
    ...overrides,
  };
  return { state, edges, skipped, symbols };
}

describe("project edge units", () => {
  it("collects edges with source, self, dedupe, and via guards", () => {
    const symbols = new Map<string, SymbolRecord>([["sym:a#A", symbol("function")]]);
    const edges: EdgeRecord[] = [];
    const seenEdges = new Set<string>();
    const { addEdge } = createEdgeCollector({ symbols, edges, seenEdges });

    addEdge("sym:a#A", "sym:a#A", "calls", "src/a.ts", 1);
    addEdge("sym:missing", "sym:a#A", "calls", "src/a.ts", 2);
    addEdge("file:src/a.ts", "sym:a#A", "imports", "src/a.ts", 3);
    addEdge("file:src/a.ts", "sym:a#A", "imports", "src/a.ts", 3);
    addEdge("sym:a#A", "sym:b#B", "calls", "src/a.ts", 4, "iface");

    expect(edges).toEqual([
      { fromId: "file:src/a.ts", toId: "sym:a#A", kind: "imports", file: "src/a.ts", line: 3 },
      {
        fromId: "sym:a#A",
        toId: "sym:b#B",
        kind: "calls",
        file: "src/a.ts",
        line: 4,
        via: "iface",
      },
    ]);
  });

  it("resolves module specifiers and records deduped file imports", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-edge-imports-"));
    cleanup.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/a.ts"), 'import { b } from "./b";\nimport("./b");\n');
    fs.writeFileSync(path.join(root, "src/b.ts"), "export const b = 1;\n");
    const compilerOptions: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    };
    const config = loadConfig(root);
    const sourceFile = ts.createSourceFile(
      path.join(root, "src/a.ts"),
      fs.readFileSync(path.join(root, "src/a.ts"), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );

    const resolver = createModuleResolver({ root, config, compilerOptions });
    expect(resolver.addModuleResolution(sourceFile, "./b")).toBe("src/b.ts");
    expect(resolver.addModuleResolution(sourceFile, "./missing")).toBeNull();

    const files = new Map<string, FileRecord>([
      [
        "src/a.ts",
        {
          path: "src/a.ts",
          module: "src",
          loc: 2,
          prodLoc: 2,
          testLoc: 0,
          generated: false,
          isTest: false,
          isEntrypoint: false,
          directive: null,
          exports: 0,
          imports: 0,
        },
      ],
    ]);
    const fileImports: FileImportEdge[] = [];
    const seenFileImports = new Set<string>();
    const collector = createFileImportCollector({
      root,
      config,
      compilerOptions,
      files,
      fileImports,
      seenFileImports,
      relOf: (sf) => path.relative(root, sf.fileName).split(path.sep).join("/"),
    });

    expect(collector.addFileImport(sourceFile, "./b", 1, false)).toBe("src/b.ts");
    expect(collector.addFileImport(sourceFile, "./b", 1, false)).toBe("src/b.ts");
    expect(collector.addFileImport(sourceFile, "./b", 1, true)).toBe("src/b.ts");
    expect(collector.addFileImport(sourceFile, "./a", 2, false)).toBe("src/a.ts");

    const dynamicSource = ts.createSourceFile(
      path.join(root, "src/a.ts"),
      '\nasync function load() { return import("./b"); }\n',
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    );
    const dynamicCall = findNodes(dynamicSource, ts.isCallExpression)[0]!;
    expect(collector.resolveDynamicImport(dynamicSource, dynamicCall)).toBe("src/b.ts");
    expect(collector.resolveDynamicImport(dynamicSource, { arguments: [] } as unknown as ts.CallExpression)).toBeNull();

    expect(fileImports).toHaveLength(3);
    expect(fileImports.map((edge) => [edge.line, edge.typeOnly])).toEqual([
      [1, false],
      [1, true],
      [2, false],
    ]);
    expect(fileImports[0]).toMatchObject({
      fromFile: "src/a.ts",
      toFile: "src/b.ts",
      specifier: "./b",
      fromModule: "root",
      toModule: "root",
      isTest: false,
    });
    expect(files.get("src/a.ts")?.imports).toBe(3);
  });

  it("resolves declaration targets, direct symbols, and default exports", () => {
    const sourceFile = parseTsx("const value = foo;\n");
    const sourceSymbol = {
      name: "source",
      getDeclarations: () => [],
    } as unknown as ts.Symbol;
    const declaration = sourceFile.statements[0]!;
    const declToId = new Map<ts.Node, string>([[declaration, "sym:a#value"]]);
    const resolved: Array<[string, string | undefined]> = [];
    const checker = {
      getSymbolAtLocation: (node: ts.Node) =>
        node === sourceFile ? sourceSymbol : undefined,
      getAliasedSymbol: (sym: ts.Symbol) => sym,
      getExportsOfModule: () => [
        { name: "default" } as unknown as ts.Symbol,
        { name: "other" } as unknown as ts.Symbol,
      ],
    } as unknown as ts.TypeChecker;
    const program = {
      getSourceFile: (fileName: string) =>
        fileName.endsWith("other.ts") ? sourceFile : undefined,
    } as unknown as ts.Program;
    const targetResolver = createSymbolTargetResolver({
      root: "/repo",
      program,
      checker,
      declToId,
      resolveSymbolTarget: (sym, _checker, _declToId, preferAccessor) => {
        const name = (sym as unknown as { name: string }).name;
        resolved.push([name, preferAccessor]);
        return `sym:a#${name}`;
      },
    });

    expect(
      targetResolver.resolveDeclarationTarget(
        { getSymbolAtLocation: () => sourceSymbol } as unknown as ts.TypeChecker,
        declaration,
        declToId
      )
    ).toBe("sym:a#source");
    expect(targetResolver.isDirectIndexedSymbol(sourceSymbol)).toBe(false);
    expect(
      targetResolver.isDirectIndexedSymbol({
        flags: 0,
        getDeclarations: () => [declaration],
      } as unknown as ts.Symbol)
    ).toBe(true);
    expect(targetResolver.resolveDefaultExportOfFile("other.ts")).toBe("sym:a#default");
    expect(targetResolver.resolveDefaultExportOfFile("missing.ts")).toBeNull();
    expect(resolved).toEqual([
      ["source", undefined],
      ["default", undefined],
    ]);
  });

  it("adds import, re-export, and export-star module statement edges", () => {
    const sourceFile = parseTsx(
      [
        'import { Button } from "./b";',
        'import type { Props } from "./b";',
        'export { Button as Btn } from "./b";',
        'export * from "./b";',
      ].join("\n")
    );
    const edges: RecordedEdge[] = [];
    const fileImports: Array<[string, number, boolean]> = [];
    const declToId = new Map<ts.Node, string>();
    const moduleSymbol = { name: "module" } as unknown as ts.Symbol;
    const checker = {
      getSymbolAtLocation: (node: ts.Node) => {
        if (ts.isStringLiteral(node)) return moduleSymbol;
        return { name: node.getText() } as unknown as ts.Symbol;
      },
      getExportsOfModule: () => [{ name: "Star" } as unknown as ts.Symbol],
    } as unknown as ts.TypeChecker;

    addModuleStatementEdges(sourceFile, "src/a.ts", "file:src/a.ts", {
      checker,
      declToId,
      addFileImport: (_sf, specifier, line, typeOnly) => {
        fileImports.push([specifier, line, typeOnly]);
        return "src/b.ts";
      },
      addEdge: (fromId, toId, kind, relative, line) => {
        edges.push({ fromId, toId, kind, relative, line });
      },
      resolveDeclarationTarget: (_checker, node) =>
        ts.isIdentifier(node) ? `sym:b#${node.text}` : null,
      resolveSymbolTarget: (sym) => `sym:b#${(sym as unknown as { name: string }).name}`,
    });

    expect(fileImports).toEqual([
      ["./b", 1, false],
      ["./b", 2, true],
      ["./b", 3, false],
      ["./b", 4, false],
    ]);
    expect(edges).toEqual([
      { fromId: "file:src/a.ts", toId: "sym:b#Button", kind: "imports", relative: "src/a.ts", line: 1 },
      { fromId: "file:src/a.ts", toId: "sym:b#Props", kind: "imports", relative: "src/a.ts", line: 2 },
      { fromId: "file:src/a.ts", toId: "sym:b#Btn", kind: "re_exports", relative: "src/a.ts", line: 3 },
      { fromId: "file:src/a.ts", toId: "sym:b#Star", kind: "re_exports", relative: "src/a.ts", line: 4 },
    ]);
    const specifier = findNodes(sourceFile, ts.isExportSpecifier)[0]!;
    expect(declToId.get(specifier)).toBe("sym:b#Btn");
  });

  it("handles JSX provider, consumer, component, and context tags", () => {
    const sourceFile = parseTsx(
      "<><Theme.Provider /><Theme.Consumer /><Widget /><ContextThing /><Plain /></>"
    );
    const targets: Record<string, string> = {
      Theme: "sym:a#ThemeContext",
      Widget: "sym:a#Widget",
      ContextThing: "sym:a#OtherContext",
    };
    const { state, edges, skipped, symbols } = createReferenceState(sourceFile, {
      resolveDeclarationTarget: (_checker, node) =>
        targets[node.getText(sourceFile)] ?? null,
    });
    symbols.set("sym:a#ThemeContext", symbol("context"));
    symbols.set("sym:a#Widget", symbol("component"));
    symbols.set("sym:a#OtherContext", symbol("context"));

    const tags = findNodes(
      sourceFile,
      (node): node is ts.JsxSelfClosingElement =>
        ts.isJsxSelfClosingElement(node) && node.tagName.getText(sourceFile) !== "Plain"
    );
    for (const tag of tags) {
      handleJsxTagReference(tag, "sym:a#App", 5, state);
    }

    expect(edges).toEqual([
      {
        fromId: "sym:a#App",
        toId: "sym:a#ThemeContext",
        kind: "provides_context",
        relative: "src/sample.tsx",
        line: 5,
      },
      {
        fromId: "sym:a#App",
        toId: "sym:a#ThemeContext",
        kind: "consumes_context",
        relative: "src/sample.tsx",
        line: 5,
      },
      {
        fromId: "sym:a#App",
        toId: "sym:a#Widget",
        kind: "renders",
        relative: "src/sample.tsx",
        line: 5,
      },
      {
        fromId: "sym:a#App",
        toId: "sym:a#OtherContext",
        kind: "provides_context",
        relative: "src/sample.tsx",
        line: 5,
      },
    ]);
    for (const tag of tags) {
      const tagName = tag.tagName;
      if (ts.isPropertyAccessExpression(tagName)) {
        expect(skipped.has(tagName.expression)).toBe(true);
      } else {
        expect(skipped.has(tagName)).toBe(true);
      }
    }
  });

  it("handles call, hook, context, createElement, and dynamic import references", () => {
    const sourceFile = parseTsx(
      [
        "function demo() {",
        "  useTheme();",
        "  useContext(ThemeContext);",
        "  React.createElement(Button);",
        "  const mod = import('./mod');",
        "}",
      ].join("\n")
    );
    const dynamicImports: string[] = [];
    const { state, edges, skipped, symbols } = createReferenceState(sourceFile, {
      checker: {
        getSymbolAtLocation: () => undefined,
        getTypeAtLocation: () => ({}),
        typeToString: () => "React.Context<Theme>",
      } as unknown as ts.TypeChecker,
      resolveDeclarationTarget: (_checker, node) => {
        const text = node.getText(sourceFile);
        if (text === "ThemeContext") return "sym:a#ThemeContext";
        if (text === "Button") return "sym:a#Button";
        return `sym:a#${text.split(".").pop()}`;
      },
      resolveDynamicImport: (_sf, call) => {
        dynamicImports.push(call.getText(sourceFile));
        return "src/mod.ts";
      },
    });
    symbols.set("sym:a#ThemeContext", symbol("context"));
    symbols.set("sym:a#useTheme", symbol("hook"));
    symbols.set("sym:a#Button", symbol("component"));

    const calls = findNodes(sourceFile, ts.isCallExpression);
    for (const call of calls) {
      handleCallReference(call, "sym:a#demo", 7, state);
    }

    expect(edges).toEqual([
      {
        fromId: "sym:a#demo",
        toId: "sym:a#useTheme",
        kind: "uses_hook",
        relative: "src/sample.tsx",
        line: 7,
      },
      {
        fromId: "sym:a#demo",
        toId: "sym:a#ThemeContext",
        kind: "consumes_context",
        relative: "src/sample.tsx",
        line: 7,
      },
      {
        fromId: "sym:a#demo",
        toId: "sym:a#useContext",
        kind: "calls",
        relative: "src/sample.tsx",
        line: 7,
      },
      {
        fromId: "sym:a#demo",
        toId: "sym:a#Button",
        kind: "renders",
        relative: "src/sample.tsx",
        line: 7,
      },
      {
        fromId: "sym:a#demo",
        toId: "sym:a#createElement",
        kind: "calls",
        relative: "src/sample.tsx",
        line: 7,
      },
    ]);
    expect(dynamicImports).toEqual(["import('./mod')"]);
    expect(skipped.has(calls[1]!.arguments[0]!)).toBe(true);
    expect(skipped.has(calls[2]!.arguments[0]!)).toBe(true);
  });

  it("handles class heritage references with extends and implements disambiguators", () => {
    const sourceFile = parseTsx("class A extends Base implements IFoo {}\n");
    const { state, edges, skipped } = createReferenceState(sourceFile, {
      resolveDeclarationTarget: (_checker, node) => `sym:a#${node.getText(sourceFile)}`,
    });
    const classNode = findNodes(sourceFile, ts.isClassDeclaration)[0]!;
    handleClassHeritageReference(classNode, "sym:a#A", 1, state);

    expect(edges).toEqual([
      {
        fromId: "sym:a#A",
        toId: "sym:a#Base",
        kind: "implements",
        relative: "src/sample.tsx",
        line: 1,
        via: "extends",
      },
      {
        fromId: "sym:a#A",
        toId: "sym:a#IFoo",
        kind: "implements",
        relative: "src/sample.tsx",
        line: 1,
        via: "implements",
      },
    ]);
    expect(skipped.size).toBe(2);
  });

  it("handles tagged template references", () => {
    const sourceFile = parseTsx("const a = tag`x`;\nconst b = hookTag`y`;\n");
    const { state, edges, skipped, symbols } = createReferenceState(sourceFile, {
      resolveDeclarationTarget: (_checker, node) => `sym:a#${node.getText(sourceFile)}`,
    });
    symbols.set("sym:a#tag", symbol("function"));
    symbols.set("sym:a#hookTag", symbol("hook"));
    const tags = findNodes(sourceFile, ts.isTaggedTemplateExpression);
    for (const tag of tags) {
      handleTaggedTemplateReference(tag, "sym:a#fn", 2, state);
    }

    expect(edges).toEqual([
      {
        fromId: "sym:a#fn",
        toId: "sym:a#tag",
        kind: "calls",
        relative: "src/sample.tsx",
        line: 2,
      },
      {
        fromId: "sym:a#fn",
        toId: "sym:a#hookTag",
        kind: "uses_hook",
        relative: "src/sample.tsx",
        line: 2,
      },
    ]);
    expect(skipped.size).toBe(2);
  });

  it("handles property access reads/writes, call exclusion, and direct-symbol filtering", () => {
    const sourceFile = parseTsx(
      ["const value = obj.prop;", "obj.written = 1;", "obj.method();", "obj.skip = 2;"].join("\n")
    );
    const accessors: Array<string | undefined> = [];
    const { state, edges, skipped } = createReferenceState(sourceFile, {
      checker: {
        getSymbolAtLocation: (node: ts.Node) => ({ node }) as unknown as ts.Symbol,
      } as unknown as ts.TypeChecker,
      resolveDeclarationTarget: (_checker, node, _declToId, preferAccessor) => {
        accessors.push(preferAccessor);
        return node.getText(sourceFile).startsWith("obj.skip")
          ? "sym:a#skip"
          : `sym:a#${node.getText(sourceFile)}`;
      },
      isDirectIndexedSymbol: (sym) =>
        !(sym as unknown as { node: ts.Node }).node.getText(sourceFile).startsWith("obj.skip"),
    });
    const accesses = findNodes(sourceFile, ts.isPropertyAccessExpression);
    for (const access of accesses) {
      handlePropertyAccessReference(access, "sym:a#fn", 3, state);
    }

    expect(accessors).toEqual(["get", "set", "set"]);
    expect(edges).toEqual([
      {
        fromId: "sym:a#fn",
        toId: "sym:a#obj.prop",
        kind: "references",
        relative: "src/sample.tsx",
        line: 3,
      },
      {
        fromId: "sym:a#fn",
        toId: "sym:a#obj.written",
        kind: "references",
        relative: "src/sample.tsx",
        line: 3,
      },
    ]);
    expect(skipped.size).toBe(2);
    for (const access of accesses.slice(0, 2)) {
      expect(skipped.has(access.name)).toBe(true);
    }
  });

  it("handles qualified name and identifier references", () => {
    const sourceFile = parseTsx("type T = NS.Thing;\nconst x = foo;\nconst y = skipMe;\n");
    const { state, edges, skipped } = createReferenceState(sourceFile, {
      checker: {
        getSymbolAtLocation: (node: ts.Node) => ({ node }) as unknown as ts.Symbol,
      } as unknown as ts.TypeChecker,
      resolveDeclarationTarget: (_checker, node) => `sym:a#${node.getText(sourceFile)}`,
    });
    const qualified = findNodes(sourceFile, ts.isQualifiedName)[0]!;
    handleQualifiedNameReference(qualified, "sym:a#fn", 4, state);

    const foo = findNodes(
      sourceFile,
      (node): node is ts.Identifier => ts.isIdentifier(node) && node.text === "foo"
    )[0]!;
    handleIdentifierReference(foo, "sym:a#fn", 5, state);

    const skipMe = findNodes(
      sourceFile,
      (node): node is ts.Identifier => ts.isIdentifier(node) && node.text === "skipMe"
    )[0]!;
    skipped.add(skipMe);
    handleIdentifierReference(skipMe, "sym:a#fn", 6, state);

    expect(edges).toEqual([
      {
        fromId: "sym:a#fn",
        toId: "sym:a#NS.Thing",
        kind: "references",
        relative: "src/sample.tsx",
        line: 4,
      },
      {
        fromId: "sym:a#fn",
        toId: "sym:a#foo",
        kind: "references",
        relative: "src/sample.tsx",
        line: 5,
      },
    ]);
    expect(skipped.has(qualified.right)).toBe(true);
  });

  it("propagates module-scope reference edges through file imports", () => {
    const edges: EdgeRecord[] = [
      { fromId: "file:src/b.ts", toId: "sym:b#value", kind: "references", file: "src/b.ts", line: 2 },
      { fromId: "file:src/b.ts", toId: "sym:b#other", kind: "imports", file: "src/b.ts", line: 1 },
      { fromId: "sym:b#fn", toId: "sym:b#value", kind: "calls", file: "src/b.ts", line: 3 },
    ];
    const fileImports: FileImportEdge[] = [
      {
        fromFile: "src/a.ts",
        toFile: "src/b.ts",
        specifier: "./b",
        line: 1,
        fromModule: "src",
        toModule: "src",
        typeOnly: false,
        isTest: false,
      },
      {
        fromFile: "src/a.ts",
        toFile: "src/b.ts",
        specifier: "./b",
        line: 2,
        fromModule: "src",
        toModule: "src",
        typeOnly: true,
        isTest: false,
      },
      {
        fromFile: "src/a.ts",
        toFile: "src/a.ts",
        specifier: "./a",
        line: 3,
        fromModule: "src",
        toModule: "src",
        typeOnly: false,
        isTest: false,
      },
    ];
    const added: RecordedEdge[] = [];
    const { addEdge } = createEdgeCollector({
      symbols: new Map(),
      edges,
      seenEdges: new Set<string>(),
    });
    propagateModuleScopeReferenceEdges(edges, fileImports, (fromId, toId, kind, relative, line, via) => {
      added.push({ fromId, toId, kind, relative, line, ...(via ? { via } : {}) });
      addEdge(fromId, toId, kind, relative, line, via);
    });

    expect(added).toEqual([
      {
        fromId: "file:src/a.ts",
        toId: "sym:b#value",
        kind: "references",
        relative: "src/b.ts",
        line: 2,
      },
    ]);
  });

  it("adds wrapper edges directly and through dynamic import default exports", () => {
    const sourceFile = parseTsx("Inner;\nimport('./lazy');\nOther;\n");
    const expressions = sourceFile.statements.map(
      (statement) => (statement as ts.ExpressionStatement).expression
    );
    const pending: PendingWrap[] = [
      { fromId: "sym:a#A", expression: expressions[0]!, sourceFile },
      { fromId: "sym:a#B", expression: expressions[1]!, sourceFile },
      { fromId: "sym:a#C", expression: expressions[2]!, sourceFile },
    ];
    const added: RecordedEdge[] = [];
    addWrapperEdges(pending, {
      checker: {} as ts.TypeChecker,
      declToId: new Map(),
      addEdge: (fromId, toId, kind, relative, line) => {
        added.push({ fromId, toId, kind, relative, line });
      },
      resolveDeclarationTarget: (_checker, node) =>
        node.getText(sourceFile) === "Inner" ? "sym:a#Inner" : null,
      resolveDynamicImport: (_sf, call) =>
        call.getText(sourceFile).includes("'./lazy'") ? "src/lazy.ts" : null,
      resolveDefaultExportOfFile: (relative) =>
        relative === "src/lazy.ts" ? "sym:lazy#default" : null,
      relOf: () => "src/a.ts",
    });

    expect(added).toEqual([
      {
        fromId: "sym:a#A",
        toId: "sym:a#Inner",
        kind: "wraps",
        relative: "src/a.ts",
        line: 1,
      },
      {
        fromId: "sym:a#B",
        toId: "sym:lazy#default",
        kind: "wraps",
        relative: "src/a.ts",
        line: 2,
      },
    ]);
  });
});
