import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, applyMcpConfig } from "../src/integration/config.js";
import { tomlHeaderPath } from "../src/integration/config/codex.js";

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-codex-config-"));
  cleanup.push(directory);
  return directory;
}

const command = { command: "/usr/bin/node", args: ["/tmp/tsray.js", "serve"] };

describe("Codex TOML configuration", () => {
  it("preserves quoted and bracket-containing TOML tables and parses headers quote-aware", () => {
    const root = temporary();
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.tsray]",
        'command = "old"',
        "",
        '["custom.section"]',
        "value = 1",
        "",
        '[projects."/Users/me/[work]"]',
        'trust_level = "trusted"',
        "",
      ].join("\n")
    );
    expect(tomlHeaderPath('["custom.section"]')).toEqual(["custom.section"]);
    expect(tomlHeaderPath('[projects."/Users/me/[work]"]')).toEqual(["projects", "/Users/me/[work]"]);
    expect(tomlHeaderPath('[\'single.[bracket]\']')).toEqual(["single.[bracket]"]);
    expect(tomlHeaderPath("[[mcp_servers.extra]]")).toEqual(["mcp_servers", "extra"]);
    expect(tomlHeaderPath("arr = [1, 2]")).toBeNull();

    const installed = applyMcpConfig(
      { format: "codex", path: file },
      "install",
      "tsray",
      { ...command, cwd: "/workspace" }
    );
    expect(installed.result).toBe("installed");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain('["custom.section"]');
    expect(text).toContain('[projects."/Users/me/[work]"]');
    const parsed = parseToml(text) as {
      mcp_servers: { tsray: { command: string; cwd: string } };
      "custom.section": { value: number };
      projects: Record<string, { trust_level: string }>;
    };
    expect(parsed.mcp_servers.tsray.cwd).toBe("/workspace");
    expect(parsed["custom.section"].value).toBe(1);
    expect(parsed.projects["/Users/me/[work]"]?.trust_level).toBe("trusted");

    const removed = applyMcpConfig({ format: "codex", path: file }, "uninstall", "tsray", command);
    expect(removed.result).toBe("removed");
    const afterText = fs.readFileSync(file, "utf8");
    expect(afterText).toContain('["custom.section"]');
    expect(afterText).toContain('[projects."/Users/me/[work]"]');
    const after = parseToml(afterText) as { mcp_servers?: Record<string, unknown> };
    expect(after.mcp_servers?.tsray).toBeUndefined();
  });

  it("refuses inline and dotted mcp_servers definitions", () => {
    const root = temporary();
    const inline = path.join(root, "inline.toml");
    fs.writeFileSync(inline, "mcp_servers = {}\n");
    expect(() => applyMcpConfig({ format: "codex", path: inline }, "install", "tsray", command)).toThrow(
      /inline table/
    );

    const dotted = path.join(root, "dotted.toml");
    fs.writeFileSync(dotted, '[mcp_servers]\n"tsray" = { command = "old" }\n');
    expect(() => applyMcpConfig({ format: "codex", path: dotted }, "install", "tsray", command)).toThrow(
      /dotted key/
    );

    const rootDotted = path.join(root, "root-dotted.toml");
    fs.writeFileSync(rootDotted, 'mcp_servers.tsray.command = "old"\n');
    expect(() => applyMcpConfig({ format: "codex", path: rootDotted }, "install", "tsray", command)).toThrow(
      /dotted key/
    );
  });

  it("throws ConfigError instead of reporting removed for inline or dotted Codex entries", () => {
    const root = temporary();
    const cases = [
      ["inline.toml", 'mcp_servers = { tsray = { command = "node", args = ["serve"] } }\n'],
      ["dotted.toml", 'mcp_servers.tsray.command = "node"\nmcp_servers.tsray.args = ["serve"]\n'],
      ["table-dotted.toml", '[mcp_servers]\ntsray.command = "node"\ntsray.args = ["serve"]\n'],
      ["table-inline.toml", '[mcp_servers]\ntsray = { command = "node", args = ["serve"] }\n'],
    ] as const;
    for (const [fileName, content] of cases) {
      const file = path.join(root, fileName);
      fs.writeFileSync(file, content);
      expect(() =>
        applyMcpConfig({ format: "codex", path: file }, "uninstall", "tsray", command)
      ).toThrow(ConfigError);
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
  });
});
