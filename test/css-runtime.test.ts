import { describe, expect, it, vi } from "vitest";

const mockState = vi.hoisted(() => ({
  browser: null as unknown,
}));

vi.mock("playwright", () => ({
  chromium: {
    launch: async () => mockState.browser,
  },
}));

import { runRuntimeCheck } from "../src/css/runtime-check.js";

describe("CSS runtime check overflow regression", () => {
  it("compares documentElement.scrollWidth against clientWidth", async () => {
    const documentElement = { scrollWidth: 1014, clientWidth: 1000 };
    const fakeDocument = {
      documentElement,
      defaultView: {
        innerWidth: 1015,
        innerHeight: 800,
        HTMLElement: class {},
        SVGElement: class {},
        getComputedStyle: () => ({}),
      },
      querySelectorAll: () => [],
    };
    (globalThis as any).document = fakeDocument;
    mockState.browser = {
      newContext: async () => ({
        newPage: async () => ({
          goto: async () => undefined,
          evaluate: async (
            fn: (viewport: string) => unknown,
            viewport: string
          ) => fn(viewport),
          close: async () => undefined,
        }),
        close: async () => undefined,
      }),
      close: async () => undefined,
    };

    try {
      const result = await runRuntimeCheck("http://localhost:3000", [
        { name: "desktop", width: 1015, height: 800 },
      ]);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "DOCUMENT_HORIZONTAL_OVERFLOW",
            details: expect.stringContaining("1000px"),
          }),
        ])
      );
    } finally {
      delete (globalThis as any).document;
      mockState.browser = null;
    }
  });
});
