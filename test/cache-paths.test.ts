import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getCacheRoot } from "../src/cache/store.js";

describe("cache root environment defaults", () => {
  it("treats empty XDG_CACHE_HOME and LOCALAPPDATA as unset", () => {
    const previous = {
      cache: process.env.XDG_CACHE_HOME,
      local: process.env.LOCALAPPDATA,
      tsray: process.env.TSRAY_CACHE_DIR,
    };
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    try {
      delete process.env.TSRAY_CACHE_DIR;
      Object.defineProperty(process, "platform", { value: "linux" });
      process.env.XDG_CACHE_HOME = "";
      expect(getCacheRoot()).toBe(path.join(os.homedir(), ".cache", "tsray"));
      const xdgCache = path.join(os.tmpdir(), "xdg-cache");
      process.env.XDG_CACHE_HOME = xdgCache;
      expect(getCacheRoot()).toBe(path.join(xdgCache, "tsray"));

      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.LOCALAPPDATA = "";
      expect(getCacheRoot()).toBe(path.join(os.homedir(), "AppData", "Local", "tsray"));
      const localAppData = path.join(os.tmpdir(), "local-app-data");
      process.env.LOCALAPPDATA = localAppData;
      expect(getCacheRoot()).toBe(path.join(localAppData, "tsray"));
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
      restore("XDG_CACHE_HOME", previous.cache);
      restore("LOCALAPPDATA", previous.local);
      restore("TSRAY_CACHE_DIR", previous.tsray);
    }
  });
});
