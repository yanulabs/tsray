import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { collectRuntimeIssues } from "../src/css/runtime-check-dom.js";
import type { ExtractContext } from "../src/css/tsx/types.js";
import {
  extractArrayLiteralExpression,
  extractBinaryExpression,
  extractCallExpression,
  extractConditionalExpression,
  extractElementAccessExpression,
  extractFromExpression,
  extractIdentifierExpression,
  extractObjectLiteralExpression,
  extractPropertyAccessExpression,
  extractStringLiteralExpression,
  extractTemplateExpression,
} from "../src/css/tsx/extractor.js";
import {
  formatRuntimeError,
  launchRuntimeBrowser,
  loadPlaywright,
  normalizeRuntimeOptions,
  runRuntimeCheck,
  runViewportCheck,
  runtimeFailureResult,
} from "../src/css/runtime-check.js";
import type {
  RuntimeBrowser,
  RuntimeCheckIssue,
  RuntimeCheckResult,
  RuntimeContext,
  RuntimePage,
} from "../src/css/runtime-check.js";

const mockState = vi.hoisted(() => ({
  browser: null as unknown,
  launchError: null as unknown,
  launches: 0,
}));

vi.mock("playwright", () => ({
  chromium: {
    launch: async () => {
      mockState.launches++;
      if (mockState.launchError) throw mockState.launchError;
      return mockState.browser;
    },
  },
}));

function createFakeBrowser(options: {
  page?: Record<string, unknown>;
  context?: Record<string, unknown>;
  newPageError?: Error;
} = {}): {
  browser: RuntimeBrowser;
  events: string[];
  newContextOptions: Array<{ viewport: { width: number; height: number } }>;
} {
  const events: string[] = [];
  const newContextOptions: Array<{ viewport: { width: number; height: number } }> = [];
  const page = {
    goto: async () => undefined,
    evaluate: async () => [],
    close: async () => undefined,
    ...options.page,
  } as unknown as RuntimePage;
  const context = {
    newPage: async () => {
      if (options.newPageError) throw options.newPageError;
      events.push("newPage");
      return page;
    },
    close: async () => {
      events.push("contextClose");
    },
    ...options.context,
  } as unknown as RuntimeContext;
  const browser = {
    newContext: async (contextOptions: { viewport: { width: number; height: number } }) => {
      newContextOptions.push(contextOptions);
      events.push("newContext");
      return context;
    },
    close: async () => {
      events.push("browserClose");
    },
  } as RuntimeBrowser;
  return { browser, events, newContextOptions };
}

describe("CSS runtime check units", () => {
  it("normalizes runtime options with defaults and bounds", () => {
    expect(normalizeRuntimeOptions()).toEqual({
      waitUntil: "networkidle",
      timeoutMs: 30000,
      waitForSelector: undefined,
    });
    expect(
      normalizeRuntimeOptions({
        waitUntil: "domcontentloaded",
        waitForSelector: "#app",
        timeoutMs: 500,
      })
    ).toEqual({
      waitUntil: "domcontentloaded",
      timeoutMs: 1000,
      waitForSelector: "#app",
    });
    expect(normalizeRuntimeOptions({ timeoutMs: 999999 })).toMatchObject({
      timeoutMs: 120000,
    });
    expect(normalizeRuntimeOptions({ timeoutMs: 1234.9 })).toMatchObject({
      timeoutMs: 1234,
    });
    expect(normalizeRuntimeOptions({ timeoutMs: Number.NaN })).toMatchObject({
      timeoutMs: 30000,
    });
    expect(normalizeRuntimeOptions({ timeoutMs: Number.POSITIVE_INFINITY })).toMatchObject({
      timeoutMs: 30000,
    });
  });

  it("formats errors and failure results", () => {
    expect(formatRuntimeError(new Error("boom"))).toBe("boom");
    expect(formatRuntimeError("oops")).toBe("oops");
    expect(formatRuntimeError(42)).toBe("42");
    expect(runtimeFailureResult("bad")).toEqual({
      ok: false,
      issue_count: 0,
      issues: [],
      error: "bad",
    });
  });

  it("launches Playwright chromium with formatted failure results", async () => {
    const { browser } = createFakeBrowser();
    let launchOptions: unknown;
    const launched = await launchRuntimeBrowser({
      chromium: {
        launch: async (options) => {
          launchOptions = options;
          return browser;
        },
      },
    });
    expect(launchOptions).toEqual({ headless: true });
    expect(launched).toEqual({ browser });

    const errorResult = await launchRuntimeBrowser({
      chromium: {
        launch: async () => {
          throw new Error("no browser");
        },
      },
    });
    expect(errorResult).toEqual({
      error:
        "Playwright could not launch Chromium: no browser. Install browsers with 'npx playwright install chromium'.",
    });

    const stringResult = await launchRuntimeBrowser({
      chromium: {
        launch: async () => {
          throw "plain failure";
        },
      },
    });
    expect(stringResult).toEqual({
      error:
        "Playwright could not launch Chromium: plain failure. Install browsers with 'npx playwright install chromium'.",
    });
  });

  it("loads Playwright and runs viewport checks through the orchestrator", async () => {
    const goto = vi.fn(async () => undefined);
    const waitForSelector = vi.fn(async () => undefined);
    const evaluate = vi.fn(async (_fn: unknown, viewportName: string) => [
      { viewport: viewportName, type: "FOUND", selector: ".box", details: "detail" },
    ]);
    const close = vi.fn(async () => undefined);
    const { browser, events, newContextOptions } = createFakeBrowser({
      page: { goto, waitForSelector, evaluate, close },
    });
    mockState.browser = browser;
    mockState.launchError = null;
    mockState.launches = 0;
    try {
      const loaded = await loadPlaywright();
      expect("playwright" in loaded).toBe(true);

      const result = await runRuntimeCheck(
        "http://example.test",
        [{ name: "desktop", width: 1000, height: 700 }],
        { waitUntil: "load", timeoutMs: 2500, waitForSelector: "#ready" }
      );
      expect(result).toEqual({
        ok: false,
        issue_count: 1,
        issues: [
          {
            viewport: "desktop",
            type: "FOUND",
            selector: ".box",
            details: "detail",
          },
        ],
      });
      expect(mockState.launches).toBe(1);
      expect(newContextOptions).toEqual([
        { viewport: { width: 1000, height: 700 } },
      ]);
      expect(goto).toHaveBeenCalledWith("http://example.test", {
        waitUntil: "load",
        timeout: 2500,
      });
      expect(waitForSelector).toHaveBeenCalledWith("#ready", { timeout: 2500 });
      expect(close).toHaveBeenCalled();
      expect(events).toEqual(["newContext", "newPage", "contextClose", "browserClose"]);
    } finally {
      mockState.browser = null;
      mockState.launchError = null;
    }
  });

  it("returns launch failures from the orchestrator without running viewports", async () => {
    mockState.launchError = new Error("launch denied");
    mockState.launches = 0;
    try {
      const result = await runRuntimeCheck("http://example.test", [
        { name: "mobile", width: 375, height: 812 },
      ]);
      expect(result).toEqual({
        ok: false,
        issue_count: 0,
        issues: [],
        error:
          "Playwright could not launch Chromium: launch denied. Install browsers with 'npx playwright install chromium'.",
      });
      expect(mockState.launches).toBe(1);
    } finally {
      mockState.launchError = null;
    }
  });

  it("runs one viewport check, maps fallback fields, and closes resources", async () => {
    const issues: RuntimeCheckIssue[] = [];
    const evaluate = vi.fn(async (fn: unknown, viewportName: string) => {
      expect(fn).toBe(collectRuntimeIssues);
      expect(viewportName).toBe("tablet");
      return [
        {},
        { viewport: "ignored", type: "TYPE", selector: "#s", details: "d" },
      ];
    });
    const close = vi.fn(async () => undefined);
    const contextClose = vi.fn(async () => undefined);
    const { browser, newContextOptions } = createFakeBrowser({
      page: { evaluate, close },
      context: { close: contextClose },
    });
    await runViewportCheck(
      browser,
      "http://example.test",
      { name: "tablet", width: 800, height: 600 },
      { waitUntil: "networkidle", timeoutMs: 30000 },
      issues
    );

    expect(newContextOptions).toEqual([
      { viewport: { width: 800, height: 600 } },
    ]);
    expect(issues).toEqual([
      { viewport: "tablet", type: "UNKNOWN", selector: "", details: "" },
      { viewport: "ignored", type: "TYPE", selector: "#s", details: "d" },
    ]);
    expect(close).toHaveBeenCalled();
    expect(contextClose).toHaveBeenCalled();
  });

  it("records viewport failures and still closes page/context", async () => {
    const issues: RuntimeCheckIssue[] = [];
    const close = vi.fn(async () => {
      throw new Error("close failed");
    });
    const contextClose = vi.fn(async () => {
      throw new Error("context close failed");
    });
    const { browser } = createFakeBrowser({
      page: {
        goto: async () => {
          throw new Error("navigation timeout");
        },
        close,
      },
      context: { close: contextClose },
    });

    await runViewportCheck(
      browser,
      "http://example.test",
      { name: "mobile", width: 375, height: 812 },
      { waitUntil: "load", timeoutMs: 1000 },
      issues
    );

    expect(issues).toEqual([
      {
        viewport: "mobile",
        type: "VIEWPORT_CHECK_FAILED",
        selector: "body",
        details: "navigation timeout",
      },
    ]);
    expect(close).toHaveBeenCalled();
    expect(contextClose).toHaveBeenCalled();
  });

  it("runs a full check with a failing page and returns issue_count", async () => {
    const { browser } = createFakeBrowser({
      page: {
        goto: async () => {
          throw new Error("blocked");
        },
      },
    });
    mockState.browser = browser;
    mockState.launchError = null;
    try {
      const result: RuntimeCheckResult = await runRuntimeCheck(
        "http://example.test",
        [{ name: "mobile", width: 375, height: 812 }]
      );
      expect(result).toEqual({
        ok: false,
        issue_count: 1,
        issues: [
          {
            viewport: "mobile",
            type: "VIEWPORT_CHECK_FAILED",
            selector: "body",
            details: "blocked",
          },
        ],
      });
    } finally {
      mockState.browser = null;
    }
  });
});

interface FakeRect {
  width: number;
  height: number;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

interface FakeElementOptions {
  id?: string;
  tagName?: string;
  className?: string;
  classList?: string[];
  hidden?: boolean;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  rect?: Partial<FakeRect>;
  clientWidth?: number;
  scrollWidth?: number;
  clientHeight?: number;
  scrollHeight?: number;
  textContent?: string;
  childElementCount?: number;
  offsetParent?: unknown;
  disabled?: boolean;
  contains?: (node: unknown) => boolean;
  closest?: (selector: string) => unknown;
  svg?: boolean;
  reads?: string[];
}

function defaultStyle(): Record<string, string> {
  return {
    display: "block",
    visibility: "visible",
    opacity: "1",
    contentVisibility: "visible",
    pointerEvents: "auto",
    position: "relative",
    overflow: "visible",
    overflowX: "visible",
    overflowY: "visible",
    textOverflow: "clip",
    webkitLineClamp: "none",
    clip: "auto",
    clipPath: "none",
    left: "auto",
    top: "auto",
  };
}

function defaultRect(overrides: Partial<FakeRect> = {}): FakeRect {
  const width = overrides.width ?? 100;
  const height = overrides.height ?? 20;
  const top = overrides.top ?? 0;
  const left = overrides.left ?? 0;
  return {
    width,
    height,
    top,
    left,
    bottom: overrides.bottom ?? top + height,
    right: overrides.right ?? left + width,
  };
}

function installFakeDom(options: {
  elements?: FakeElementOptions[];
  documentElement?: { clientWidth?: number; scrollWidth?: number };
  innerWidth?: number;
  innerHeight?: number;
  topElement?: unknown;
}): { issues: (viewportName: string) => Array<Record<string, string>>; restore: () => void } {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

  class FakeHTMLElement {
    readonly opts: FakeElementOptions;
    constructor(opts: FakeElementOptions) {
      this.opts = opts;
    }
    get id(): string {
      return this.opts.id ?? "";
    }
    get tagName(): string {
      return this.opts.tagName ?? "DIV";
    }
    get className(): string {
      return this.opts.className ?? "";
    }
    get classList(): string[] {
      return this.opts.classList ?? [];
    }
    get hidden(): boolean {
      return this.opts.hidden ?? false;
    }
    get style(): Record<string, string> {
      return { ...defaultStyle(), ...(this.opts.style ?? {}) };
    }
    get clientWidth(): number {
      this.opts.reads?.push("clientWidth");
      return this.opts.clientWidth ?? 100;
    }
    get scrollWidth(): number {
      this.opts.reads?.push("scrollWidth");
      return this.opts.scrollWidth ?? 100;
    }
    get clientHeight(): number {
      this.opts.reads?.push("clientHeight");
      return this.opts.clientHeight ?? 20;
    }
    get scrollHeight(): number {
      this.opts.reads?.push("scrollHeight");
      return this.opts.scrollHeight ?? 20;
    }
    get textContent(): string {
      this.opts.reads?.push("textContent");
      return this.opts.textContent ?? "";
    }
    get childElementCount(): number {
      this.opts.reads?.push("childElementCount");
      return this.opts.childElementCount ?? 0;
    }
    get offsetParent(): unknown {
      return this.opts.offsetParent === undefined ? {} : this.opts.offsetParent;
    }
    get disabled(): boolean {
      return this.opts.disabled ?? false;
    }
    getAttribute(name: string): string | null {
      return this.opts.attrs?.[name] ?? null;
    }
    getBoundingClientRect(): FakeRect {
      return defaultRect(this.opts.rect);
    }
    contains(node: unknown): boolean {
      return this.opts.contains ? this.opts.contains(node) : node === this;
    }
    closest(selector: string): unknown {
      return this.opts.closest ? this.opts.closest(selector) : null;
    }
  }
  class FakeSVGElement extends FakeHTMLElement {}

  const elements = (options.elements ?? []).map((opts) =>
    opts.svg ? new FakeSVGElement(opts) : new FakeHTMLElement(opts)
  );
  const documentElement = {
    clientWidth: options.documentElement?.clientWidth ?? 1000,
    scrollWidth: options.documentElement?.scrollWidth ?? 1000,
  };
  const view = {
    innerWidth: options.innerWidth ?? 1024,
    innerHeight: options.innerHeight ?? 768,
    HTMLElement: FakeHTMLElement,
    SVGElement: FakeSVGElement,
    getComputedStyle: (element: FakeHTMLElement) => element.style,
  };
  const fakeDocument = {
    defaultView: view,
    documentElement,
    querySelectorAll: () => elements,
    elementFromPoint: () => options.topElement ?? null,
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: fakeDocument,
  });
  return {
    issues: (viewportName) => collectRuntimeIssues(viewportName),
    restore: () => {
      if (previousDocument) {
        Object.defineProperty(globalThis, "document", previousDocument);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    },
  };
}

describe("runtime-check DOM script", () => {
  it("returns an empty list without a document", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    delete (globalThis as { document?: unknown }).document;
    try {
      expect(collectRuntimeIssues("desktop")).toEqual([]);
    } finally {
      if (previous) Object.defineProperty(globalThis, "document", previous);
    }
  });

  it("reports document horizontal overflow using the layout viewport width", () => {
    const dom = installFakeDom({
      documentElement: { clientWidth: 1000, scrollWidth: 1014 },
      elements: [],
    });
    try {
      expect(dom.issues("desktop")).toEqual([
        {
          viewport: "desktop",
          type: "DOCUMENT_HORIZONTAL_OVERFLOW",
          selector: "html",
          details: "scrollWidth (1014px) exceeds viewport (1000px).",
        },
      ]);
    } finally {
      dom.restore();
    }

    const fallbackDom = installFakeDom({
      documentElement: { clientWidth: 0, scrollWidth: 950 },
      innerWidth: 900,
      elements: [],
    });
    try {
      expect(fallbackDom.issues("mobile")).toEqual([
        {
          viewport: "mobile",
          type: "DOCUMENT_HORIZONTAL_OVERFLOW",
          selector: "html",
          details: "scrollWidth (950px) exceeds viewport (900px).",
        },
      ]);
    } finally {
      fallbackDom.restore();
    }
  });

  it("detects overflow, clipped text, collapsed and obscured controls while skipping hidden elements", () => {
    const topElement = {
      id: "overlay",
      tagName: "DIV",
      classList: [] as string[],
      contains: () => false,
    };
    const dom = installFakeDom({
      topElement,
      elements: [
        {
          id: "box",
          tagName: "DIV",
          clientWidth: 100,
          scrollWidth: 103,
          style: { overflowX: "visible", textOverflow: "clip", overflowY: "hidden" },
          textContent: "long",
          clientHeight: 20,
          scrollHeight: 24,
        },
        { className: "sr-only", clientWidth: 10, scrollWidth: 30, style: { overflowX: "visible" } },
        { attrs: { "aria-hidden": "true" }, clientWidth: 10, scrollWidth: 30, style: { overflowX: "visible" } },
        { style: { display: "none" }, clientWidth: 10, scrollWidth: 30 },
        { offsetParent: null, clientWidth: 10, scrollWidth: 30, style: { overflowX: "visible" } },
        { svg: true, clientWidth: 10, scrollWidth: 30, style: { overflowX: "visible" } },
        { tagName: "SCRIPT", clientWidth: 10, scrollWidth: 30, style: { overflowX: "visible" } },
        {
          id: "collapse",
          tagName: "BUTTON",
          rect: { width: 0, height: 10 },
          clientWidth: 0,
          scrollWidth: 0,
        },
        {
          id: "covered",
          tagName: "BUTTON",
          rect: { width: 20, height: 20, top: 10, left: 10 },
        },
      ],
    });
    try {
      expect(dom.issues("desktop")).toEqual([
        {
          viewport: "desktop",
          type: "ELEMENT_HORIZONTAL_OVERFLOW",
          selector: "#box",
          details:
            "Content width (103px) overflows container (100px) with overflow-x: visible.",
        },
        {
          viewport: "desktop",
          type: "CLIPPED_TEXT",
          selector: "#box",
          details:
            "Vertical clipping detected: scrollHeight (24px) > clientHeight (20px).",
        },
        {
          viewport: "desktop",
          type: "COLLAPSED_INTERACTIVE_ELEMENT",
          selector: "#collapse",
          details: "Visible interactive control collapsed to 0x10px.",
        },
        {
          viewport: "desktop",
          type: "OBSCURED_INTERACTIVE_ELEMENT",
          selector: "#covered",
          details: "Control center (20,20) is covered by '#overlay'.",
        },
      ]);
    } finally {
      dom.restore();
    }
  });

  it("skips visually hidden styles, disabled controls, and obscured elements that are contained", () => {
    const dom = installFakeDom({
      topElement: { id: "overlay", tagName: "DIV", classList: [], contains: () => false },
      elements: [
        {
          style: {
            display: "block",
            overflow: "hidden",
            clip: "rect(0px, 0px, 0px, 0px)",
          },
          rect: { width: 1, height: 1 },
          clientWidth: 10,
          scrollWidth: 30,
        },
        {
          style: { clipPath: "inset(50%)" },
          clientWidth: 10,
          scrollWidth: 30,
        },
        {
          style: { position: "absolute", left: "-1000px" },
          clientWidth: 10,
          scrollWidth: 30,
        },
        {
          tagName: "BUTTON",
          disabled: true,
          rect: { width: 0, height: 0 },
        },
        {
          tagName: "BUTTON",
          rect: { width: 20, height: 20 },
          contains: () => true,
        },
      ],
    });
    try {
      expect(dom.issues("desktop")).toEqual([]);
    } finally {
      dom.restore();
    }
  });

  it("short-circuits DOM layout reads for ancestor containers and inline elements", () => {
    const containerReads: string[] = [];
    const inlineReads: string[] = [];
    const dom = installFakeDom({
      elements: [
        {
          id: "container",
          childElementCount: 2,
          textContent: "not leaf text",
          clientHeight: 20,
          scrollHeight: 24,
          style: { overflowY: "hidden" },
          reads: containerReads,
        },
        {
          id: "inline",
          tagName: "SPAN",
          style: { display: "inline", overflowX: "visible" },
          clientWidth: 10,
          scrollWidth: 30,
          childElementCount: 1,
          reads: inlineReads,
        },
      ],
    });
    try {
      expect(dom.issues("desktop")).toEqual([]);
    } finally {
      dom.restore();
    }
    expect(containerReads).not.toContain("textContent");
    expect(containerReads).not.toContain("clientHeight");
    expect(containerReads).not.toContain("scrollHeight");
    expect(inlineReads).not.toContain("clientWidth");
    expect(inlineReads).not.toContain("scrollWidth");
  });
});

function parseTsx(text: string): ts.SourceFile {
  return ts.createSourceFile(
    "/virtual/sample.tsx",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
}

function findFirst<T extends ts.Node>(
  sourceFile: ts.SourceFile,
  predicate: (node: ts.Node) => node is T
): T {
  let found: T | undefined;
  const visit = (node: ts.Node): void => {
    if (!found && predicate(node)) {
      found = node;
      return;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (!found) throw new Error("expected node not found");
  return found;
}

function singleExpression(text: string): {
  sourceFile: ts.SourceFile;
  expression: ts.Expression;
} {
  const sourceFile = parseTsx(text);
  const statement = sourceFile.statements[0]!;
  if (!ts.isExpressionStatement(statement)) {
    throw new Error("expected expression statement");
  }
  return { sourceFile, expression: statement.expression };
}

const EMPTY_TYPE = {
  isStringLiteral: () => false,
  isUnion: () => false,
} as unknown as ts.Type;

function unionType(values: string[]): ts.Type {
  return {
    isStringLiteral: () => false,
    isUnion: () => true,
    types: values.map((value) => ({
      isStringLiteral: () => true,
      value,
      flags: 0,
    })),
  } as unknown as ts.Type;
}

function createExtractionContext(
  overrides: Partial<ExtractContext> = {}
): ExtractContext {
  const checker = {
    getTypeAtLocation: () => EMPTY_TYPE,
    getSymbolAtLocation: () => undefined,
  } as unknown as ts.TypeChecker;
  return {
    sourceFile: parseTsx(""),
    checker,
    root: "/repo",
    tsFile: "src/Component.tsx",
    project: {} as ExtractContext["project"],
    moduleImports: new Map(),
    namedModuleImports: new Map(),
    bindings: [],
    resolvingVariables: new Set(),
    ...overrides,
  };
}

const LINE = 7;
const COMPONENT = "Component";

describe("CSS TSX expression extraction units", () => {
  it("extracts string and template literal expressions", () => {
    const sourceFile = parseTsx('"one two";\n`three four`;');
    const stringExpression = (
      sourceFile.statements[0] as ts.ExpressionStatement
    ).expression as ts.StringLiteral;
    const templateExpression = (
      sourceFile.statements[1] as ts.ExpressionStatement
    ).expression as ts.NoSubstitutionTemplateLiteral;
    const context = createExtractionContext();
    extractStringLiteralExpression(stringExpression, context, LINE, COMPONENT);
    extractStringLiteralExpression(templateExpression, context, LINE, COMPONENT);
    expect(context.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "one",
        resolutionKind: "static",
      },
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "two",
        resolutionKind: "static",
      },
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "three",
        resolutionKind: "static",
      },
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "four",
        resolutionKind: "static",
      },
    ]);

    const template = singleExpression("`prefix-${value}-suffix`;");
    const templateContext = createExtractionContext();
    extractTemplateExpression(
      template.expression as ts.TemplateExpression,
      templateContext,
      LINE,
      COMPONENT
    );
    expect(templateContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "prefix-*-suffix",
        resolutionKind: "dynamic-unresolved",
      },
    ]);
  });

  it("extracts binary logical and concatenation expressions", () => {
    const sourceFile = parseTsx(
      [
        'flag && "shown";',
        '"left" || "right";',
        '"q" ?? "fallback";',
        '"day-" + modifier;',
        "1 - 2;",
      ].join("\n")
    );
    const context = createExtractionContext();
    for (const statement of sourceFile.statements) {
      extractBinaryExpression(
        (statement as ts.ExpressionStatement).expression as ts.BinaryExpression,
        context,
        LINE,
        COMPONENT
      );
    }
    expect(
      context.bindings.map((binding) => [
        binding.className,
        binding.resolutionKind,
      ])
    ).toEqual([
      ["shown", "static"],
      ["left", "static"],
      ["right", "static"],
      ["q", "static"],
      ["fallback", "static"],
      ["day-*", "dynamic-unresolved"],
    ]);
  });

  it("extracts identifier imports, module objects, and local variables", () => {
    const named = singleExpression("theme;").expression as ts.Identifier;
    const namedContext = createExtractionContext({
      namedModuleImports: new Map([
        [
          "theme",
          { targetCssFile: "src/theme.module.css", className: "theme-root" },
        ],
      ]),
    });
    extractIdentifierExpression(named, namedContext, LINE, COMPONENT);
    expect(namedContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/theme.module.css",
        className: "theme-root",
        resolutionKind: "static",
      },
    ]);

    const moduleObject = singleExpression("styles;").expression as ts.Identifier;
    const moduleContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
    });
    extractIdentifierExpression(moduleObject, moduleContext, LINE, COMPONENT);
    expect(moduleContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/styles.module.css",
        className: "*",
        resolutionKind: "dynamic-unresolved",
      },
    ]);

    const localSource = parseTsx('const box = "box-class";\nbox;');
    const declaration = findFirst(localSource, ts.isVariableDeclaration);
    const identifiers: ts.Identifier[] = [];
    const visitIdentifiers = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === "box") identifiers.push(node);
      ts.forEachChild(node, visitIdentifiers);
    };
    visitIdentifiers(localSource);
    const reference = identifiers[identifiers.length - 1]!;
    const localChecker = {
      getSymbolAtLocation: (node: ts.Node) =>
        node === reference ? { declarations: [declaration] } : undefined,
      getTypeAtLocation: () => EMPTY_TYPE,
    } as unknown as ts.TypeChecker;
    const localContext = createExtractionContext({ checker: localChecker });
    extractIdentifierExpression(reference, localContext, LINE, COMPONENT);
    expect(localContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "box-class",
        resolutionKind: "static",
      },
    ]);

    const guardedContext = createExtractionContext({
      checker: localChecker,
      resolvingVariables: new Set([declaration]),
    });
    extractIdentifierExpression(reference, guardedContext, LINE, COMPONENT);
    expect(guardedContext.bindings).toEqual([]);
  });

  it("extracts property access module and typed literals", () => {
    const moduleAccess = singleExpression("styles.root;").expression;
    const moduleContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
    });
    extractPropertyAccessExpression(
      moduleAccess as ts.PropertyAccessExpression,
      moduleContext,
      LINE,
      COMPONENT
    );
    expect(moduleContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/styles.module.css",
        className: "root",
        resolutionKind: "static",
      },
    ]);

    const typedAccess = singleExpression("Theme.DARK;").expression;
    const typedContext = createExtractionContext({
      checker: {
        getTypeAtLocation: () => unionType(["dark", "light"]),
        getSymbolAtLocation: () => undefined,
      } as unknown as ts.TypeChecker,
    });
    extractPropertyAccessExpression(
      typedAccess as ts.PropertyAccessExpression,
      typedContext,
      LINE,
      COMPONENT
    );
    expect(typedContext.bindings.map((binding) => binding.className)).toEqual([
      "dark",
      "light",
    ]);
  });

  it("extracts element access module, typed, global, and dynamic bindings", () => {
    const moduleAccess = singleExpression('styles["root"];').expression;
    const moduleContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
    });
    extractElementAccessExpression(
      moduleAccess as ts.ElementAccessExpression,
      moduleContext,
      LINE,
      COMPONENT
    );
    expect(moduleContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/styles.module.css",
        className: "root",
        resolutionKind: "static",
      },
    ]);

    const typedAccess = singleExpression("styles[key];").expression;
    const typedContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
      checker: {
        getTypeAtLocation: (node: ts.Node) =>
          ts.isIdentifier(node) && node.text === "key"
            ? unionType(["alpha", "beta"])
            : EMPTY_TYPE,
        getSymbolAtLocation: () => undefined,
      } as unknown as ts.TypeChecker,
    });
    extractElementAccessExpression(
      typedAccess as ts.ElementAccessExpression,
      typedContext,
      LINE,
      COMPONENT
    );
    expect(
      typedContext.bindings.map((binding) => [
        binding.className,
        binding.resolutionKind,
      ])
    ).toEqual([
      ["alpha", "type-resolved"],
      ["beta", "type-resolved"],
    ]);

    const globalAccess = singleExpression('Theme["DARK"];').expression;
    const globalContext = createExtractionContext({
      checker: {
        getTypeAtLocation: () => unionType(["dark"]),
        getSymbolAtLocation: () => undefined,
      } as unknown as ts.TypeChecker,
    });
    extractElementAccessExpression(
      globalAccess as ts.ElementAccessExpression,
      globalContext,
      LINE,
      COMPONENT
    );
    expect(globalContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "dark",
        resolutionKind: "static",
      },
    ]);

    const dynamicAccess = singleExpression("styles[key];").expression;
    const dynamicContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
    });
    extractElementAccessExpression(
      dynamicAccess as ts.ElementAccessExpression,
      dynamicContext,
      LINE,
      COMPONENT
    );
    expect(dynamicContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/styles.module.css",
        className: "*",
        resolutionKind: "dynamic-unresolved",
      },
    ]);
  });

  it("extracts call helpers, transforms, concat, and unknown helper targets", () => {
    const helper = singleExpression('clsx("a", "b");').expression as ts.CallExpression;
    const helperContext = createExtractionContext();
    extractCallExpression(helper, helperContext, LINE, COMPONENT);
    expect(helperContext.bindings.map((binding) => binding.className)).toEqual([
      "a",
      "b",
    ]);

    const transform = singleExpression('"a b".trim();')
      .expression as ts.CallExpression;
    const transformContext = createExtractionContext();
    extractCallExpression(transform, transformContext, LINE, COMPONENT);
    expect(transformContext.bindings.map((binding) => binding.className)).toEqual([
      "a",
      "b",
    ]);

    const concat = singleExpression('"a".concat("b");')
      .expression as ts.CallExpression;
    const concatContext = createExtractionContext();
    extractCallExpression(concat, concatContext, LINE, COMPONENT);
    expect(concatContext.bindings.map((binding) => binding.className)).toEqual([
      "a",
      "b",
    ]);

    const unknown = singleExpression("custom(styles.root);")
      .expression as ts.CallExpression;
    const unknownContext = createExtractionContext({
      moduleImports: new Map([["styles", "src/styles.module.css"]]),
    });
    extractCallExpression(unknown, unknownContext, LINE, COMPONENT);
    expect(unknownContext.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: "src/styles.module.css",
        className: "*",
        resolutionKind: "dynamic-unresolved",
      },
    ]);
  });

  it("extracts array, conditional, and object literal expressions", () => {
    const arrayExpression = singleExpression('["a", ...["b"]];')
      .expression as ts.ArrayLiteralExpression;
    const arrayContext = createExtractionContext();
    extractArrayLiteralExpression(arrayExpression, arrayContext, LINE, COMPONENT);
    expect(arrayContext.bindings.map((binding) => binding.className)).toEqual([
      "a",
      "b",
    ]);

    const conditionalExpression = singleExpression('flag ? "yes" : "no";')
      .expression as ts.ConditionalExpression;
    const conditionalContext = createExtractionContext();
    extractConditionalExpression(
      conditionalExpression,
      conditionalContext,
      LINE,
      COMPONENT
    );
    expect(
      conditionalContext.bindings.map((binding) => binding.className)
    ).toEqual(["yes", "no"]);

    const objectSource = parseTsx(
      '({ "a-key": 1, ["x" + "y"]: 2, shorthand, ...["spread"] });'
    );
    const objectExpression = findFirst(
      objectSource,
      ts.isObjectLiteralExpression
    );
    const objectContext = createExtractionContext();
    extractObjectLiteralExpression(
      objectExpression,
      objectContext,
      LINE,
      COMPONENT
    );
    expect(
      objectContext.bindings.map((binding) => binding.className)
    ).toEqual(["a-key", "xy", "shorthand", "spread"]);
  });

  it("dispatches unwrapped expressions and ignores unsupported expression kinds", () => {
    const sourceFile = parseTsx('("wrapped" as string);\n123;');
    const first = (
      sourceFile.statements[0] as ts.ExpressionStatement
    ).expression;
    const second = (
      sourceFile.statements[1] as ts.ExpressionStatement
    ).expression;
    const context = createExtractionContext();
    extractFromExpression(first, context, LINE, COMPONENT);
    extractFromExpression(second, context, LINE, COMPONENT);
    expect(context.bindings).toEqual([
      {
        tsFile: "src/Component.tsx",
        line: LINE,
        componentName: COMPONENT,
        targetCssFile: null,
        className: "wrapped",
        resolutionKind: "static",
      },
    ]);
  });
});
