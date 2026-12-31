import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, applyMcpConfig } from "../src/integration/config.js";
import { splitTomlKey, tomlHeaderPath } from "../src/integration/config/codex.js";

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

  it("rejects array lines, commas, and invalid bare keys in table headers", () => {
    expect(tomlHeaderPath('  ["a", "b"]')).toBeNull();
    expect(tomlHeaderPath('["a", "b"]')).toBeNull();
    expect(tomlHeaderPath("[a, b]")).toBeNull();
    expect(tomlHeaderPath("[a,b]")).toBeNull();
    expect(tomlHeaderPath("[a b]")).toBeNull();
    expect(tomlHeaderPath("[a..b]")).toBeNull();
    expect(tomlHeaderPath("[.a]")).toBeNull();
    expect(tomlHeaderPath("[a.]")).toBeNull();
    expect(tomlHeaderPath("[]")).toBeNull();
    expect(tomlHeaderPath('[a."b,c"]')).toEqual(["a", "b,c"]);
    expect(tomlHeaderPath("[a.b-c_1]")).toEqual(["a", "b-c_1"]);
    expect(splitTomlKey('"a", "b"')).toBeNull();
    expect(splitTomlKey("a,b")).toBeNull();
    expect(splitTomlKey("a b")).toBeNull();
    expect(splitTomlKey("a..b")).toBeNull();
  });

  it("preserves indented array lines when removing a Codex server block", () => {
    const root = temporary();
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      [
        "matrix = [",
        '  ["a", "b"],',
        '  ["c", "d"],',
        "]",
        "",
        "[mcp_servers.tsray]",
        'command = "old"',
        "options = [",
        '  ["x", "y"],',
        "]",
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n")
    );

    const installed = applyMcpConfig({ format: "codex", path: file }, "install", "tsray", command);
    expect(installed.result).toBe("installed");
    const parsed = parseToml(fs.readFileSync(file, "utf8")) as {
      matrix: string[][];
      mcp_servers: Record<string, { command: string; options?: string[][] }>;
    };
    expect(parsed.matrix).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(parsed.mcp_servers.tsray?.command).toBe(command.command);
    expect(parsed.mcp_servers.tsray?.options).toBeUndefined();
    expect(parsed.mcp_servers.other?.command).toBe("other");
  });

  it("ignores table, inline, and dotted key text inside multiline strings", () => {
    const root = temporary();
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      [
        'model = "gpt-5"',
        'developer_instructions = """',
        "Prefer small diffs.",
        "[mcp_servers.tsray]",
        'command = "fake"',
        "mcp_servers = { fake = {} }",
        'mcp_servers.tsray.command = "fake"',
        '["a", "b"]',
        '"""',
        "",
        "[profiles.literal]",
        "notes = '''",
        "[mcp_servers.other]",
        'command = "fake-other"',
        "mcp_servers.tsray.args = []",
        "'''",
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n")
    );

    const installed = applyMcpConfig({ format: "codex", path: file }, "install", "tsray", command);
    expect(installed.result).toBe("installed");
    const parsed = parseToml(fs.readFileSync(file, "utf8")) as {
      developer_instructions: string;
      profiles: { literal: { notes: string } };
      mcp_servers: Record<string, { command: string }>;
    };
    expect(parsed.developer_instructions).toContain("[mcp_servers.tsray]");
    expect(parsed.developer_instructions).toContain("mcp_servers = { fake = {} }");
    expect(parsed.profiles.literal.notes).toContain("[mcp_servers.other]");
    expect(parsed.mcp_servers.tsray?.command).toBe(command.command);
    expect(parsed.mcp_servers.other?.command).toBe("other");

    const removed = applyMcpConfig({ format: "codex", path: file }, "uninstall", "tsray", command);
    expect(removed.result).toBe("removed");
    const after = parseToml(fs.readFileSync(file, "utf8")) as {
      developer_instructions: string;
      profiles: { literal: { notes: string } };
      mcp_servers?: Record<string, { command: string }>;
    };
    expect(after.developer_instructions).toContain("[mcp_servers.tsray]");
    expect(after.profiles.literal.notes).toContain("[mcp_servers.other]");
    expect(after.mcp_servers?.tsray).toBeUndefined();
    expect(after.mcp_servers?.other?.command).toBe("other");
  });

  it("replaces a server block containing multiline strings with table-like text", () => {
    const root = temporary();
    const file = path.join(root, "config.toml");
    fs.writeFileSync(
      file,
      [
        'model = "gpt-5"',
        "",
        "[mcp_servers.tsray]",
        'command = "old"',
        'developer_instructions = """',
        "Use [mcp_servers.other] carefully.",
        "[mcp_servers.other]",
        'command = "not-a-header"',
        '"""',
        "",
        "[mcp_servers.other]",
        'command = "other"',
        "",
      ].join("\n")
    );

    const installed = applyMcpConfig({ format: "codex", path: file }, "install", "tsray", command);
    expect(installed.result).toBe("installed");
    const parsed = parseToml(fs.readFileSync(file, "utf8")) as {
      mcp_servers: Record<string, { command: string; developer_instructions?: string }>;
    };
    expect(parsed.mcp_servers.tsray?.command).toBe(command.command);
    expect(parsed.mcp_servers.tsray?.developer_instructions).toBeUndefined();
    expect(parsed.mcp_servers.other?.command).toBe("other");

    const removed = applyMcpConfig({ format: "codex", path: file }, "uninstall", "tsray", command);
    expect(removed.result).toBe("removed");
    const after = parseToml(fs.readFileSync(file, "utf8")) as {
      mcp_servers?: Record<string, { command: string }>;
    };
    expect(after.mcp_servers?.tsray).toBeUndefined();
    expect(after.mcp_servers?.other?.command).toBe("other");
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
