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
import type { SymbolRegistrar } from "../src/index/indexer/project-symbols.js";
import {
  addProjectFileRecords,
  collectOwnedSourceFiles,
} from "../src/index/indexer/project-file-records.js";
import { registerClassDeclaration } from "../src/index/indexer/project-class-registration.js";
import {
  addSymbolDeclarations,
  collectExplicitExportDeclarations,
  indexSourceFileSymbols,
  registerDeclarationStatement,
  registerEnumDeclaration,
  registerExportAssignment,
  registerExportStatements,
  registerFunctionDeclaration,
  registerInterfaceDeclaration,
  registerLocalExportDeclaration,
  registerTypeAliasDeclaration,
  registerVariableStatement,
  type SymbolExtractionContext,
} from "../src/index/indexer/project-symbol-declarations.js";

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

function createProgramWithFiles(files: Record<string, string>): {
  root: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  names: string[];
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-symbol-units-"));
  cleanup.push(root);
  const names: string[] = [];
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
    names.push(absolute);
  }
  const program = ts.createProgram(names, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    jsx: ts.JsxEmit.Preserve,
    skipLibCheck: true,
    types: [],
  });
  return { root, program, checker: program.getTypeChecker(), names };
}

interface RegistrationCall {
  sourceFile: ts.SourceFile;
  node: ts.Node;
  name: string;
  kind: string;
  container: string | null;
  exported: boolean;
  defaultExport: boolean;
  propsType: string | null;
  signature: string;
  members: number;
  parentId: string | null;
  hashSignature: string;
}

function createCaptureRegistrar(): {
  calls: RegistrationCall[];
  registrar: SymbolRegistrar;
} {
  const calls: RegistrationCall[] = [];
  const registrar = {
    register: (
      sourceFile: ts.SourceFile,
      node: ts.Node,
      name: string,
      kind: string,
      container: string | null,
      exported: boolean,
      defaultExport: boolean,
      propsType: string | null,
      signature: string,
      members = 0,
      parentId: string | null = null,
      hashSignature = signature
    ): string => {
      const id = `sym:test#${name}#${calls.length}`;
      calls.push({
        sourceFile,
        node,
        name,
        kind,
        container,
        exported,
        defaultExport,
        propsType,
        signature,
        members,
        parentId,
        hashSignature,
      });
      return id;
    },
  } as unknown as SymbolRegistrar;
  return { calls, registrar };
}

function fileRecord(
  relative: string,
  extra: Partial<FileRecord> = {}
): FileRecord {
  return {
    path: relative,
    module: "root",
    loc: 1,
    prodLoc: 1,
    testLoc: 0,
    generated: false,
    isTest: false,
    isEntrypoint: false,
    directive: null,
    exports: 0,
    imports: 0,
    ...extra,
  };
}

function createSymbolContext(
  checker: ts.TypeChecker,
  registrar: SymbolRegistrar,
  overrides: Partial<SymbolExtractionContext> = {}
): SymbolExtractionContext {
  return {
    checker,
    registrar,
    declToId: new Map(),
    files: new Map(),
    symbols: new Map(),
    pendingWraps: [],
    resolveDeclarationTarget: () => null,
    resolveSymbolTarget: () => null,
    ...overrides,
  };
}

describe("project symbol indexing units", () => {
  it("collects owned non-declaration source files in order", () => {
    const source = ts.createSourceFile(
      "/repo/src/a.ts",
      "export const a = 1;",
      ts.ScriptTarget.Latest,
      true
    );
    const declaration = ts.createSourceFile(
      "/repo/src/a.d.ts",
      "export declare const b: number;",
      ts.ScriptTarget.Latest,
      true
    );
    const mismatch = ts.createSourceFile(
      "/repo/src/real.ts",
      "export const c = 1;",
      ts.ScriptTarget.Latest,
      true
    );
    const byRequestedPath = new Map<string, ts.SourceFile>([
      ["/repo/src/a.ts", source],
      ["/repo/src/a.d.ts", declaration],
      ["/repo/src/alias.ts", mismatch],
    ]);
    const program = {
      getSourceFile: (file: string) => byRequestedPath.get(file),
    } as unknown as ts.Program;

    const result = collectOwnedSourceFiles(program, [
      "/repo/src/missing.ts",
      "/repo/src/a.d.ts",
      "/repo/src/alias.ts",
      "/repo/src/a.ts",
    ]);
    expect(result).toEqual([source]);
  });

  it("adds file records with module, test, generated, directive, and entrypoint flags", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-file-records-"));
    cleanup.push(root);
    const config = loadConfig(root);
    const sourceFiles = [
      ts.createSourceFile(
        path.join(root, "src/components/Button.tsx"),
        '"use client";\nexport const Button = 1;',
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX
      ),
      ts.createSourceFile(
        path.join(root, "src/components/Button.test.tsx"),
        "import './Button';",
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX
      ),
      ts.createSourceFile(
        path.join(root, "src/generated/types.ts"),
        "// @generated\nexport type T = 1;",
        ts.ScriptTarget.Latest,
        true
      ),
      ts.createSourceFile(
        path.join(root, "src/entry.ts"),
        "export const entry = 1;",
        ts.ScriptTarget.Latest,
        true
      ),
    ];
    const files = new Map<string, FileRecord>();
    const modules = new Set<string>();
    addProjectFileRecords(
      sourceFiles,
      (sourceFile) =>
        path.relative(root, sourceFile.fileName).split(path.sep).join("/"),
      { config, packageEntrypoints: ["src/entry.ts"], files, modules }
    );

    expect([...modules].sort()).toEqual(["components", "generated", "root"]);
    expect(files.get("src/components/Button.tsx")).toMatchObject({
      module: "components",
      loc: 2,
      prodLoc: 2,
      testLoc: 0,
      generated: false,
      isTest: false,
      isEntrypoint: false,
      directive: "use client",
      exports: 0,
      imports: 0,
    });
    expect(files.get("src/components/Button.test.tsx")).toMatchObject({
      module: "components",
      loc: 1,
      prodLoc: 0,
      testLoc: 1,
      generated: false,
      isTest: true,
      isEntrypoint: false,
    });
    expect(files.get("src/generated/types.ts")).toMatchObject({
      module: "generated",
      loc: 2,
      prodLoc: 0,
      testLoc: 0,
      generated: true,
      isTest: false,
    });
    expect(files.get("src/entry.ts")).toMatchObject({
      module: "root",
      loc: 1,
      prodLoc: 1,
      isEntrypoint: true,
    });
  });

  it("registers a class and all of its member kinds", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/Widget.ts": [
        "export class Widget {",
        "  constructor(private value: string) {}",
        "  run() { return this.value; }",
        "  get label(): string { return this.value; }",
        "  set label(next: string) { this.value = next; }",
        "  handler = () => this.value;",
        "  private secret() {}",
        "}",
      ].join("\n"),
    });
    const sourceFile = program.getSourceFile(path.join(root, "src/Widget.ts"))!;
    const classNode = findNodes(sourceFile, ts.isClassDeclaration)[0]!;
    const { calls, registrar } = createCaptureRegistrar();
    registerClassDeclaration(sourceFile, classNode, "src/Widget.ts", {
      checker,
      registrar,
    });

    expect(calls.map((call) => call.name)).toEqual([
      "Widget",
      "constructor",
      "run",
      "label",
      "set:label",
      "handler",
      "secret",
    ]);
    const classId = "sym:test#Widget#0";
    expect(calls[0]).toMatchObject({
      kind: "class",
      container: null,
      exported: true,
      defaultExport: false,
      members: 6,
      parentId: null,
    });
    expect(calls[1]).toMatchObject({
      kind: "method",
      container: "Widget",
      exported: true,
      signature: "constructor(private value: string)",
      parentId: classId,
    });
    expect(calls.slice(2).every((call) => call.parentId === classId)).toBe(true);
    expect(calls.slice(2).map((call) => call.kind)).toEqual([
      "method",
      "method",
      "method",
      "method",
      "method",
    ]);
    expect(calls[6]).toMatchObject({ exported: false });
    expect(calls[5]).toMatchObject({ exported: true });
  });

  it("registers function, interface, type alias, and enum declarations", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/sample.ts": [
        "export function greet(name: string): string { return name; }",
        "export default function () { return 1; }",
        "export interface Props { a: string; b?: number; }",
        "export type Pair = { left: number; right: number };",
        "export enum Color { Red, Green }",
      ].join("\n"),
    });
    const sourceFile = program.getSourceFile(path.join(root, "src/sample.ts"))!;
    const { calls, registrar } = createCaptureRegistrar();
    const deps = { checker, registrar };

    const functions = findNodes(sourceFile, ts.isFunctionDeclaration);
    registerFunctionDeclaration(sourceFile, functions[0]!, "src/sample.ts", deps);
    registerFunctionDeclaration(sourceFile, functions[1]!, "src/sample.ts", deps);
    registerInterfaceDeclaration(
      sourceFile,
      findNodes(sourceFile, ts.isInterfaceDeclaration)[0]!,
      deps
    );
    registerTypeAliasDeclaration(
      sourceFile,
      findNodes(sourceFile, ts.isTypeAliasDeclaration)[0]!,
      deps
    );
    registerEnumDeclaration(
      sourceFile,
      findNodes(sourceFile, ts.isEnumDeclaration)[0]!,
      deps
    );

    expect(calls.map((call) => [call.name, call.kind])).toEqual([
      ["greet", "function"],
      ["Sample", "function"],
      ["Props", "interface"],
      ["Pair", "type"],
      ["Color", "enum"],
    ]);
    expect(calls[0]).toMatchObject({
      exported: true,
      defaultExport: false,
      propsType: null,
      container: null,
    });
    expect(calls[1]).toMatchObject({ exported: true, defaultExport: true });
    expect(calls[2]).toMatchObject({ exported: true, members: 2, container: null });
    expect(calls[3]).toMatchObject({ exported: true, members: 2, container: null });
    expect(calls[4]).toMatchObject({ exported: true, members: 2, container: null });
    for (const call of calls.slice(2)) {
      expect(typeof call.hashSignature).toBe("string");
      expect(call.hashSignature.length).toBeGreaterThan(0);
    }
  });

  it("registers variable declarations across literal, binding, callable, hook, and context shapes", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/vars.ts": [
        "interface Context<T> { value: T }",
        "declare function createContext<T>(value: T): Context<T>;",
        "declare function typedCallable(): string;",
        "const plain = 1;",
        "let declared: number;",
        "export { declared };",
        'export const exportedValue = "x";',
        'export const { alpha, beta: renamed } = { alpha: "a", beta: "b" };',
        "export const handler = () => 1;",
        "export const useThing = typedCallable;",
        'export const Ctx = createContext({ mode: "dark" });',
      ].join("\n"),
    });
    const sourceFile = program.getSourceFile(path.join(root, "src/vars.ts"))!;
    const { calls, registrar } = createCaptureRegistrar();
    const context = createSymbolContext(checker, registrar);

    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const explicit = new Set<ts.Node>();
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === "declared") {
          explicit.add(declaration);
        }
      }
      registerVariableStatement(sourceFile, statement, explicit, context);
    }

    expect(calls.map((call) => [call.name, call.kind, call.exported])).toEqual([
      ["declared", "variable", true],
      ["exportedValue", "variable", true],
      ["alpha", "variable", true],
      ["renamed", "variable", true],
      ["handler", "function", true],
      ["useThing", "hook", true],
      ["Ctx", "context", true],
    ]);
  });

  it("collects explicit export declarations and adds aliased symbol declarations", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/exports.ts": [
        "const alpha = 1;",
        "const beta = 2;",
        "export { alpha };",
        "export default beta;",
      ].join("\n"),
    });
    const sourceFile = program.getSourceFile(path.join(root, "src/exports.ts"))!;
    const { registrar } = createCaptureRegistrar();
    const context = createSymbolContext(checker, registrar);
    const explicit = collectExplicitExportDeclarations(sourceFile, context);
    const declarations = findNodes(sourceFile, ts.isVariableDeclaration);
    const alphaDecl = declarations.find(
      (declaration) => declaration.name.getText(sourceFile) === "alpha"
    )!;
    const betaDecl = declarations.find(
      (declaration) => declaration.name.getText(sourceFile) === "beta"
    )!;
    expect(explicit.has(alphaDecl)).toBe(true);
    expect(explicit.has(betaDecl)).toBe(true);

    const target = new Set<ts.Node>();
    addSymbolDeclarations(checker, checker.getSymbolAtLocation(alphaDecl.name), target);
    expect(target.has(alphaDecl)).toBe(true);
    addSymbolDeclarations(checker, undefined, target);
    expect(target.size).toBe(1);
  });

  it("registers default assignments, local exports, and dispatches export statements", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/demo.ts": ["const value = 1;", "export default value;"].join("\n"),
      "src/local.ts": ["const value = 1;", "export { value as default };"].join("\n"),
      "src/export-all.ts": ["const value = 1;", "export { value };"].join("\n"),
      "src/anon.ts": ["export default () => 1;"].join("\n"),
    });
    const demoFile = program.getSourceFile(path.join(root, "src/demo.ts"))!;
    const localFile = program.getSourceFile(path.join(root, "src/local.ts"))!;
    const exportAllFile = program.getSourceFile(path.join(root, "src/export-all.ts"))!;
    const anonFile = program.getSourceFile(path.join(root, "src/anon.ts"))!;
    const valueSymbol = {
      id: "sym:demo#value",
      name: "value",
      file: "src/demo.ts",
      exported: false,
      defaultExport: false,
      isEntrypoint: false,
    } as SymbolRecord;
    const demoContext = createSymbolContext(checker, createCaptureRegistrar().registrar, {
      symbols: new Map([["sym:demo#value", valueSymbol]]),
      files: new Map([["src/demo.ts", fileRecord("src/demo.ts", { isEntrypoint: true })]]),
      resolveDeclarationTarget: () => "sym:demo#value",
    });
    registerExportAssignment(
      demoFile,
      findNodes(demoFile, ts.isExportAssignment)[0]!,
      "src/demo.ts",
      demoContext
    );
    expect(valueSymbol).toMatchObject({
      exported: true,
      defaultExport: true,
      isEntrypoint: true,
    });
    expect([...demoContext.declToId.values()]).toEqual(["sym:demo#value"]);

    const localSymbol = {
      id: "sym:local#value",
      name: "value",
      file: "src/local.ts",
      exported: false,
      defaultExport: false,
      isEntrypoint: true,
    } as SymbolRecord;
    const localContext = createSymbolContext(checker, createCaptureRegistrar().registrar, {
      symbols: new Map([["sym:local#value", localSymbol]]),
      files: new Map([["src/local.ts", fileRecord("src/local.ts", { isEntrypoint: true })]]),
      resolveSymbolTarget: () => "sym:local#value",
    });
    const localExport = findNodes(localFile, ts.isExportDeclaration)[0]!;
    registerLocalExportDeclaration(localExport, localContext);
    expect(localSymbol).toMatchObject({
      exported: true,
      defaultExport: true,
      isEntrypoint: true,
    });
    const localSpecifier = findNodes(localFile, ts.isExportSpecifier)[0]!;
    expect(localContext.declToId.get(localSpecifier)).toBe("sym:local#value");

    const dispatchSymbol = {
      id: "sym:export-all#value",
      name: "value",
      file: "src/export-all.ts",
      exported: false,
      defaultExport: false,
      isEntrypoint: false,
    } as SymbolRecord;
    const dispatchContext = createSymbolContext(checker, createCaptureRegistrar().registrar, {
      symbols: new Map([["sym:export-all#value", dispatchSymbol]]),
      resolveSymbolTarget: () => "sym:export-all#value",
    });
    registerExportStatements(exportAllFile, "src/export-all.ts", dispatchContext);
    expect(dispatchSymbol.exported).toBe(true);

    const { calls: anonCalls, registrar: anonRegistrar } = createCaptureRegistrar();
    const anonContext = createSymbolContext(checker, anonRegistrar);
    registerExportAssignment(
      anonFile,
      findNodes(anonFile, ts.isExportAssignment)[0]!,
      "src/anon.ts",
      anonContext
    );
    expect(anonCalls).toHaveLength(1);
    expect(anonCalls[0]).toMatchObject({
      name: "Anon",
      exported: true,
      defaultExport: true,
    });
    expect(anonContext.declToId.size).toBe(1);
  });

  it("dispatches declaration statements and indexes one source file", () => {
    const { root, program, checker } = createProgramWithFiles({
      "src/unit.ts": [
        "export const answer = 42;",
        "export default answer;",
      ].join("\n"),
    });
    const sourceFile = program.getSourceFile(path.join(root, "src/unit.ts"))!;
    const { calls, registrar } = createCaptureRegistrar();
    const context = createSymbolContext(checker, registrar, {
      resolveDeclarationTarget: () => "sym:test#answer#0",
      symbols: new Map([
        [
          "sym:test#answer#0",
          {
            id: "sym:test#answer#0",
            name: "answer",
            file: "src/unit.ts",
            exported: false,
            defaultExport: false,
            isEntrypoint: false,
          } as SymbolRecord,
        ],
      ]),
    });

    const directCalls = createCaptureRegistrar();
    const directContext = createSymbolContext(checker, directCalls.registrar);
    registerDeclarationStatement(
      sourceFile,
      sourceFile.statements[0]!,
      "src/unit.ts",
      new Set(),
      directContext
    );
    expect(directCalls.calls.map((call) => call.name)).toEqual(["answer"]);

    indexSourceFileSymbols(sourceFile, "src/unit.ts", context);
    expect(calls.map((call) => call.name)).toEqual(["answer"]);
    expect(context.declToId.size).toBe(1);
  });
});
