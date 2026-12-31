import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const startServeMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {
    void _args;
  })
);
vi.mock("../src/mcp/server.js", () => ({ startServe: startServeMock }));

import { handleServe } from "../src/cli/commands/serve.js";

const fixture = fileURLToPath(new URL("./fixtures/react-app", import.meta.url));
const envKeys = ["TSRAY_PORT", "TSRAY_PORT_RANGE", "TSRAY_STRICT_PORT"] as const;

async function withServeEnv<T>(
  updates: Partial<Record<(typeof envKeys)[number], string | undefined>>,
  fn: () => Promise<T>
): Promise<T> {
  const original = new Map<string, string | undefined>();
  for (const key of envKeys) {
    original.set(key, process.env[key]);
    const value = updates[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("serve CLI environment selection", () => {
  it("passes TSRAY_PORT, TSRAY_PORT_RANGE, and TSRAY_STRICT_PORT to startServe", async () => {
    startServeMock.mockClear();
    await withServeEnv(
      { TSRAY_PORT: "4322", TSRAY_PORT_RANGE: "17", TSRAY_STRICT_PORT: undefined },
      async () => {
        await handleServe([fixture], {
          db: ":memory:",
          "no-watch": true,
          "log-level": "off",
        });
      }
    );
    try {
      const args = startServeMock.mock.calls.at(-1);
      expect(args?.[2]).toMatchObject({
        port: 4322,
        portRange: 17,
        strictPort: false,
        host: "127.0.0.1",
        watch: false,
        logLevel: "off",
      });
    } finally {
      const store = startServeMock.mock.calls.at(-1)?.[1] as
        | { close: () => void }
        | undefined;
      store?.close();
    }

    startServeMock.mockClear();
    await withServeEnv(
      { TSRAY_PORT: "4325", TSRAY_PORT_RANGE: "5", TSRAY_STRICT_PORT: "true" },
      async () => {
        await handleServe([fixture], {
          db: ":memory:",
          "no-watch": true,
          "log-level": "off",
        });
      }
    );
    try {
      const args = startServeMock.mock.calls.at(-1);
      expect(args?.[2]).toMatchObject({
        port: 4325,
        portRange: 5,
        strictPort: true,
      });
    } finally {
      const store = startServeMock.mock.calls.at(-1)?.[1] as
        | { close: () => void }
        | undefined;
      store?.close();
    }
  });

  it("uses default port settings when environment flags are unset", async () => {
    startServeMock.mockClear();
    await withServeEnv(
      { TSRAY_PORT: undefined, TSRAY_PORT_RANGE: undefined, TSRAY_STRICT_PORT: undefined },
      async () => {
        await handleServe([fixture], {
          db: ":memory:",
          "no-watch": true,
          "log-level": "off",
        });
      }
    );
    try {
      const args = startServeMock.mock.calls.at(-1);
      expect(args?.[2]).toMatchObject({
        port: 4321,
        portRange: 100,
        strictPort: false,
      });
    } finally {
      const store = startServeMock.mock.calls.at(-1)?.[1] as
        | { close: () => void }
        | undefined;
      store?.close();
    }
  });
});
