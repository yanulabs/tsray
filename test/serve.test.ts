import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { DualCacheStore } from "../src/cache/store.js";
import type { IndexController } from "../src/index/watch.js";
import { startServe } from "../src/mcp/server.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-serve-"));
  cleanup.push(directory);
  return directory;
}

function fakeServe() {
  const snapshot = {
    indexedAt: "2026-01-01T00:00:00.000Z",
    durationMs: 0,
    filesCount: 0,
    symbols: new Map(),
    edges: [],
    prodErrors: [],
    warnings: [],
  };
  const calls = { rebuild: 0, startWatch: 0, stop: 0, close: 0 };
  const controller = {
    indexer: {
      root: os.tmpdir(),
      analysisRevision: 0,
      getAnalysisProjects: () => [],
    },
    rebuild: vi.fn(async () => {
      calls.rebuild++;
      return snapshot;
    }),
    startWatch: vi.fn(() => {
      calls.startWatch++;
    }),
    stop: vi.fn(async () => {
      calls.stop++;
    }),
    getSnapshot: vi.fn(async () => snapshot),
    status: vi.fn(() => ({
      index_state: "ready",
      indexed_at: snapshot.indexedAt,
      served_indexed_at: snapshot.indexedAt,
      duration_ms: 0,
      prod_errors: 0,
      warnings: 0,
      served_prod_errors: 0,
      files: 0,
      symbols: 0,
      edges: 0,
      last_error: null,
    })),
  };
  const store = {
    close: vi.fn(() => {
      calls.close++;
    }),
  };
  return {
    controller: controller as unknown as IndexController,
    store: store as unknown as DualCacheStore,
    calls,
  };
}

const processEvents = [
  "SIGINT",
  "SIGTERM",
  "uncaughtException",
  "unhandledRejection",
] as const;

interface ProcessHarness {
  input: PassThrough;
  exits: Array<number | string | undefined>;
  cleanup: () => void;
}

function isolateProcess(): ProcessHarness {
  const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const previousListeners = new Map(
    processEvents.map((event) => [event, process.listeners(event)])
  );
  const input = new PassThrough();
  const exits: Array<number | string | undefined> = [];
  const originalSetTimeout = globalThis.setTimeout;
  const timers: NodeJS.Timeout[] = [];
  const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = originalSetTimeout(callback, delay, ...args);
    if (delay === 4000) {
      timers.push(handle);
      handle.unref();
    }
    return handle;
  }) as typeof setTimeout);
  Object.defineProperty(process, "stdin", {
    value: input,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
    code?: number | string | null
  ) => {
    exits.push(code === null ? undefined : code);
    return undefined as never;
  }) as typeof process.exit);

  return {
    input,
    exits,
    cleanup: () => {
      for (const timer of timers) clearTimeout(timer);
      exitSpy.mockRestore();
      timeoutSpy.mockRestore();
      Object.defineProperty(process, "stdin", originalStdin);
      for (const event of processEvents) {
        const previous = previousListeners.get(event)!;
        for (const listener of process.listeners(event)) {
          if (!previous.includes(listener)) process.removeListener(event, listener);
        }
      }
    },
  };
}

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for condition");
}

async function occupyPort(): Promise<{ port: number; close: () => Promise<void> }> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const port = (server.address() as net.AddressInfo).port;
      if (port <= 65_000) {
        return {
          port,
          close: () =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        };
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } catch {
      server.close();
    }
  }
  throw new Error("could not reserve a port");
}

describe("startServe", () => {
  it("falls back across the port range, writes a port file, serves health, and shuts down on stdin end", async () => {
    const root = temporary();
    const portFile = path.join(root, "serve-port.json");
    const busy = await occupyPort();
    const harness = isolateProcess();
    const { controller, store, calls } = fakeServe();
    try {
      await startServe(controller, store, {
        host: "127.0.0.1",
        port: busy.port,
        portRange: 20,
        strictPort: false,
        watch: false,
        open: false,
        portFile,
        logLevel: "off",
      });

      await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, "utf8").trim() !== "");
      const info = JSON.parse(fs.readFileSync(portFile, "utf8")) as {
        url: string;
        pid: number;
      };
      expect(info.pid).toBe(process.pid);
      const url = new URL(info.url);
      const chosenPort = Number(url.port);
      expect(url.hostname).toBe("127.0.0.1");
      expect(chosenPort).not.toBe(busy.port);
      expect(chosenPort).toBeGreaterThan(busy.port);
      expect(chosenPort).toBeLessThanOrEqual(busy.port + 20);
      expect(calls.rebuild).toBe(1);
      expect(calls.startWatch).toBe(0);

      const response = await fetch(new URL("api/health", url));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { ok: boolean };
      expect(body.ok).toBe(true);

      harness.input.end();
      harness.input.resume();
      await waitFor(() => harness.exits.length > 0);
      expect(harness.exits).toEqual([0]);
      expect(calls.stop).toBe(1);
      expect(calls.close).toBe(1);
      expect(fs.existsSync(portFile)).toBe(false);
    } finally {
      harness.cleanup();
      await busy.close();
    }
  });

  it("fails without scanning when strictPort is set and the preferred port is busy", async () => {
    const root = temporary();
    const portFile = path.join(root, "strict-port.json");
    const busy = await occupyPort();
    const harness = isolateProcess();
    const { controller, store } = fakeServe();
    try {
      await expect(
        startServe(controller, store, {
          host: "127.0.0.1",
          port: busy.port,
          portRange: 20,
          strictPort: true,
          watch: false,
          open: false,
          portFile,
          logLevel: "off",
        })
      ).rejects.toThrow(/No free port in range/);
      expect(fs.existsSync(portFile)).toBe(false);
      expect(harness.exits).toEqual([]);
    } finally {
      harness.cleanup();
      await busy.close();
    }
  });
});
