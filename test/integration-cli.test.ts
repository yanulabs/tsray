import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { handleIntegrationCommand } from "../src/cli/commands/integration-commands.js";
import { displayPath } from "../src/integration/clients.js";
import {
  runMcpIntegration,
  runSkillIntegration,
  type McpIntegrationOptions,
  type SkillIntegrationOptions,
} from "../src/cli/integration.js";

const promptState = vi.hoisted(() => ({
  answer: "",
  questions: [] as string[],
}));

vi.mock("node:readline/promises", () => ({
  default: {
    createInterface: () => ({
      question: async (query: string) => {
        promptState.questions.push(query);
        return promptState.answer;
      },
      close: () => {},
    }),
  },
}));

const cleanup: string[] = [];

afterAll(() => {
  for (const directory of cleanup) fs.rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "tsray-integration-cli-"));
  cleanup.push(directory);
  return directory;
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "PATH",
  "OPENCODE_CONFIG",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "TSRAY_PROJECT_ROOT",
  "TSRAY_MCP_TARGET",
  "TSRAY_MCP_SCOPE",
  "TSRAY_MCP_NAME",
  "TSRAY_MCP_FORMAT",
  "TSRAY_MCP_CONFIG",
  "TSRAY_MCP_COMMAND",
  "TSRAY_MCP_ARGS",
  "TSRAY_MCP_CWD",
  "TSRAY_SKILL_TARGET",
  "TSRAY_SKILL_SCOPE",
  "TSRAY_SKILL_NAME",
  "TSRAY_SKILL_MODE",
  "TSRAY_SKILL_DIR",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

async function withProcessEnv<T>(
  updates: Partial<Record<EnvKey, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const original = new Map<EnvKey, string | undefined>();
  for (const key of ENV_KEYS) {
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

async function capture<T>(
  fn: () => Promise<T> | T
): Promise<{ value: T; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: string | Uint8Array
  ) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stdout.write);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array
  ) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write);
  try {
    const value = await fn();
    return { value, stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

function baseMcp(
  root: string,
  overrides: Partial<McpIntegrationOptions> = {}
): McpIntegrationOptions {
  const home = path.join(root, "home");
  return {
    action: "install",
    targets: [],
    scope: "global",
    name: "tsray",
    args: "serve",
    dryRun: false,
    yes: true,
    interactive: false,
    home,
    projectRoot: path.join(root, "project"),
    env: { PATH: "", HOME: home },
    platform: "linux",
    ...overrides,
  };
}

function baseSkill(
  root: string,
  overrides: Partial<SkillIntegrationOptions> = {}
): SkillIntegrationOptions {
  const home = path.join(root, "home");
  return {
    action: "install",
    targets: [],
    scope: "global",
    name: "tsray",
    mode: "copy",
    dryRun: false,
    yes: true,
    interactive: false,
    home,
    projectRoot: path.join(root, "project"),
    env: { PATH: "", HOME: home },
    platform: "linux",
    ...overrides,
  };
}

describe("MCP and skill integration against a temporary HOME", () => {
  it("installs, reports, reinstalls idempotently, and uninstalls MCP configs", async () => {
    const root = temporary();
    const config = path.join(root, "home", ".config", "opencode", "opencode.json");

    const installed = await capture(() =>
      runMcpIntegration(baseMcp(root, { targets: ["opencode"] }))
    );
    expect(installed.value).toBe(0);
    expect(installed.stdout).toContain("configured MCP server");
    expect(fs.existsSync(config)).toBe(true);
    const first = fs.readFileSync(config, "utf8");

    const status = await capture(() =>
      runMcpIntegration(baseMcp(root, { action: "status", targets: ["opencode"] }))
    );
    expect(status.value).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual([
      {
        path: displayPath(config, { home: path.join(root, "home"), platform: "linux" }),
        format: "opencode",
        configured: true,
      },
    ]);

    const again = await capture(() =>
      runMcpIntegration(baseMcp(root, { targets: ["opencode"] }))
    );
    expect(again.value).toBe(0);
    expect(fs.readFileSync(config, "utf8")).toBe(first);

    const dryAgain = await capture(() =>
      runMcpIntegration(baseMcp(root, { dryRun: true, targets: ["opencode"] }))
    );
    expect(dryAgain.value).toBe(0);
    expect(JSON.parse(dryAgain.stdout)[0]).toMatchObject({
      result: "already_installed",
      changed: false,
    });

    const removed = await capture(() =>
      runMcpIntegration(baseMcp(root, { action: "uninstall", targets: ["opencode"] }))
    );
    expect(removed.value).toBe(0);
    expect(removed.stdout).toContain("removed MCP server");
    const data = readJson(config) as { mcp?: { servers?: Record<string, unknown> } };
    expect(data.mcp?.servers?.tsray).toBeUndefined();

    const missing = await capture(() =>
      runMcpIntegration(baseMcp(root, { action: "status", targets: ["opencode"] }))
    );
    expect(missing.value).toBe(1);
    expect(JSON.parse(missing.stdout)[0]).toMatchObject({ configured: false });
  });

  it("installs, reports, reinstalls, and uninstalls skills", async () => {
    const root = temporary();
    const destination = path.join(
      root,
      "home",
      ".config",
      "opencode",
      "skills",
      "tsray",
      "SKILL.md"
    );

    const installed = await capture(() =>
      runSkillIntegration(baseSkill(root, { targets: ["opencode"] }))
    );
    expect(installed.value).toBe(0);
    expect(installed.stdout).toContain("installed skill");
    expect(fs.existsSync(destination)).toBe(true);

    const again = await capture(() =>
      runSkillIntegration(baseSkill(root, { targets: ["opencode"] }))
    );
    expect(again.value).toBe(0);
    expect(fs.existsSync(destination)).toBe(true);

    const status = await capture(() =>
      runSkillIntegration(baseSkill(root, { action: "status", targets: ["opencode"] }))
    );
    expect(status.value).toBe(0);
    expect(JSON.parse(status.stdout)[0]).toMatchObject({ result: "installed" });

    const removed = await capture(() =>
      runSkillIntegration(baseSkill(root, { action: "uninstall", targets: ["opencode"] }))
    );
    expect(removed.value).toBe(0);
    expect(fs.existsSync(path.dirname(destination))).toBe(false);

    const missing = await capture(() =>
      runSkillIntegration(baseSkill(root, { action: "status", targets: ["opencode"] }))
    );
    expect(missing.value).toBe(1);
  });

  it("selects detected and installed targets and handles undetected cases", async () => {
    const emptyRoot = temporary();
    await expect(
      runMcpIntegration(baseMcp(emptyRoot, { targets: ["detected"] }))
    ).rejects.toThrow(/no existing client/);
    const noUninstall = await capture(() =>
      runMcpIntegration(
        baseMcp(emptyRoot, { action: "uninstall", targets: ["detected"] })
      )
    );
    expect(noUninstall.value).toBe(0);
    expect(noUninstall.stdout).toBe("");

    const detectedRoot = temporary();
    const detectedHome = path.join(detectedRoot, "home");
    fs.mkdirSync(path.join(detectedHome, ".cursor"), { recursive: true });
    const detected = await capture(() =>
      runMcpIntegration(
        baseMcp(detectedRoot, { dryRun: true, targets: ["detected"] })
      )
    );
    expect(detected.value).toBe(0);
    const detectedJson = JSON.parse(detected.stdout) as Array<{
      path: string;
      format: string;
      after: string;
    }>;
    expect(detectedJson).toHaveLength(1);
    expect(detectedJson[0]).toMatchObject({
      path: displayPath(path.join(detectedHome, ".cursor", "mcp.json"), {
        home: detectedHome,
        platform: "linux",
      }),
      format: "cursor",
    });
    expect(detectedJson[0]?.after).toContain('"tsray"');

    const installedRoot = temporary();
    await capture(() =>
      runMcpIntegration(baseMcp(installedRoot, { targets: ["opencode"] }))
    );
    const installed = await capture(() =>
      runMcpIntegration(
        baseMcp(installedRoot, { action: "uninstall", targets: ["installed"] })
      )
    );
    expect(installed.value).toBe(0);
    expect(installed.stdout).toContain("removed MCP server");
    const config = path.join(installedRoot, "home", ".config", "opencode", "opencode.json");
    expect((readJson(config) as { mcp?: unknown }).mcp).toBeUndefined();
  });

  it("uses interactive selection unless explicit targets are supplied", async () => {
    const root = temporary();
    promptState.questions.length = 0;
    promptState.answer = "cursor";
    const interactive = await capture(() =>
      runMcpIntegration(baseMcp(root, { interactive: true, yes: false, targets: [] }))
    );
    expect(interactive.value).toBe(0);
    expect(promptState.questions.length).toBeGreaterThan(0);
    expect(interactive.stderr).toContain("Available targets:");
    expect(fs.existsSync(path.join(root, "home", ".cursor", "mcp.json"))).toBe(true);
    expect(fs.existsSync(path.join(root, "home", ".config", "opencode", "opencode.json"))).toBe(
      false
    );

    const before = promptState.questions.length;
    promptState.answer = "gemini";
    const explicit = await capture(() =>
      runMcpIntegration(
        baseMcp(root, { interactive: true, yes: false, targets: ["opencode"] })
      )
    );
    expect(explicit.value).toBe(0);
    expect(promptState.questions.length).toBe(before);
    expect(fs.existsSync(path.join(root, "home", ".config", "opencode", "opencode.json"))).toBe(
      true
    );
    expect(fs.existsSync(path.join(root, "home", ".gemini", "settings.json"))).toBe(false);

    promptState.answer = "gemini";
    const skillInteractive = await capture(() =>
      runSkillIntegration(baseSkill(root, { interactive: true, yes: false, targets: [] }))
    );
    expect(skillInteractive.value).toBe(0);
    expect(promptState.questions.length).toBeGreaterThan(before);
    expect(
      fs.existsSync(path.join(root, "home", ".gemini", "skills", "tsray", "SKILL.md"))
    ).toBe(true);
  });

  it("drives integration commands from environment variables and --target flags", async () => {
    const root = temporary();
    const home = path.join(root, "home");
    const xdg = path.join(root, "xdg");
    const project = path.join(root, "project");
    const previousExitCode = process.exitCode;
    try {
      await withProcessEnv(
        {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: xdg,
          PATH: "",
          TSRAY_PROJECT_ROOT: project,
          TSRAY_MCP_TARGET: "opencode,cursor,gemini,codex",
          TSRAY_MCP_CWD: "/work/from-env",
          TSRAY_SKILL_TARGET: undefined,
          TSRAY_SKILL_MODE: undefined,
          TSRAY_SKILL_DIR: undefined,
        },
        async () => {
          process.exitCode = undefined;
          const install = await capture(() =>
            handleIntegrationCommand("install-mcp", [], { yes: true })
          );
          expect(install.value).toBe(true);
          expect(process.exitCode).toBe(0);

          const opencode = readJson(path.join(xdg, "opencode", "opencode.json")) as {
            mcp: { servers: { tsray: { cwd: string } } };
          };
          expect(opencode.mcp.servers.tsray.cwd).toBe("/work/from-env");
          expect(
            (readJson(path.join(home, ".cursor", "mcp.json")).mcpServers as Record<
              string,
              { cwd: string }
            >).tsray?.cwd
          ).toBe("/work/from-env");
          expect(
            (readJson(path.join(home, ".gemini", "settings.json")).mcpServers as Record<
              string,
              { cwd: string }
            >).tsray?.cwd
          ).toBe("/work/from-env");
          const codexText = fs.readFileSync(
            path.join(home, ".codex", "config.toml"),
            "utf8"
          );
          expect(codexText).toContain('cwd = "/work/from-env"');

          process.exitCode = undefined;
          const flagInstall = await capture(() =>
            handleIntegrationCommand("install-mcp", [], {
              yes: true,
              target: "agents",
              cwd: "/work/from-flag",
            })
          );
          expect(flagInstall.value).toBe(true);
          expect(process.exitCode).toBe(0);
          expect(
            (readJson(path.join(home, ".agents", "mcp.json")).mcpServers as Record<
              string,
              { cwd?: string }
            >).tsray?.cwd
          ).toBe("/work/from-flag");
          expect(
            (readJson(path.join(home, ".cursor", "mcp.json")).mcpServers as Record<
              string,
              { cwd: string }
            >).tsray?.cwd
          ).toBe("/work/from-env");

          process.exitCode = undefined;
          const uninstall = await capture(() =>
            handleIntegrationCommand("uninstall-mcp", [], {
              yes: true,
              target: "agents",
            })
          );
          expect(uninstall.value).toBe(true);
          expect(process.exitCode).toBe(0);
          expect(
            (readJson(path.join(home, ".agents", "mcp.json")) as { mcpServers?: unknown })
              .mcpServers
          ).toBeUndefined();
          expect(fs.existsSync(path.join(home, ".cursor", "mcp.json"))).toBe(true);
        }
      );
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("drives skill commands from environment variables and uninstalls links", async () => {
    const root = temporary();
    const home = path.join(root, "home");
    const xdg = path.join(root, "xdg");
    const project = path.join(root, "project");
    const previousExitCode = process.exitCode;
    const destination = path.join(xdg, "opencode", "skills", "tsray");
    try {
      await withProcessEnv(
        {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: xdg,
          PATH: "",
          TSRAY_PROJECT_ROOT: project,
          TSRAY_MCP_TARGET: undefined,
          TSRAY_MCP_CWD: undefined,
          TSRAY_SKILL_TARGET: "opencode",
          TSRAY_SKILL_MODE: "link",
          TSRAY_SKILL_DIR: undefined,
        },
        async () => {
          process.exitCode = undefined;
          const install = await capture(() =>
            handleIntegrationCommand("install-skill", [], { yes: true })
          );
          expect(install.value).toBe(true);
          expect(process.exitCode).toBe(0);
          expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);

          process.exitCode = undefined;
          const status = await capture(() =>
            handleIntegrationCommand("skill-status", [], { yes: true })
          );
          expect(status.value).toBe(true);
          expect(process.exitCode).toBe(0);
          expect(JSON.parse(status.stdout)[0]).toMatchObject({
            result: "installed",
            mode: "link",
          });

          process.exitCode = undefined;
          const uninstall = await capture(() =>
            handleIntegrationCommand("uninstall-skill", [], {
              yes: true,
              target: "opencode",
            })
          );
          expect(uninstall.value).toBe(true);
          expect(process.exitCode).toBe(0);
          expect(fs.existsSync(destination)).toBe(false);
        }
      );
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it("emits pure JSON on stdout for dry-run installs and uninstalls", async () => {
    const root = temporary();

    const mcpInstall = await capture(() =>
      runMcpIntegration(baseMcp(root, { dryRun: true, targets: ["opencode"] }))
    );
    expect(mcpInstall.value).toBe(0);
    expect(JSON.parse(mcpInstall.stdout)[0]).toMatchObject({
      result: "installed",
      changed: true,
    });
    expect(mcpInstall.stdout).not.toContain("would configure");
    const mcpFile = path.join(root, "home", ".config", "opencode", "opencode.json");
    expect(fs.existsSync(mcpFile)).toBe(false);

    await capture(() => runMcpIntegration(baseMcp(root, { targets: ["opencode"] })));
    const mcpUninstall = await capture(() =>
      runMcpIntegration(
        baseMcp(root, { action: "uninstall", dryRun: true, targets: ["opencode"] })
      )
    );
    expect(mcpUninstall.value).toBe(0);
    expect(JSON.parse(mcpUninstall.stdout)[0]).toMatchObject({
      result: "removed",
      changed: true,
    });
    expect(mcpUninstall.stdout).not.toContain("would remove");
    expect(fs.readFileSync(mcpFile, "utf8")).toContain('"tsray"');

    const skillInstall = await capture(() =>
      runSkillIntegration(baseSkill(root, { dryRun: true, targets: ["opencode"] }))
    );
    expect(skillInstall.value).toBe(0);
    expect(JSON.parse(skillInstall.stdout)[0]).toMatchObject({ result: "installed" });
    expect(skillInstall.stdout).not.toContain("would install");
    const skillDestination = path.join(
      root,
      "home",
      ".config",
      "opencode",
      "skills",
      "tsray"
    );
    expect(fs.existsSync(skillDestination)).toBe(false);

    await capture(() => runSkillIntegration(baseSkill(root, { targets: ["opencode"] })));
    const skillUninstall = await capture(() =>
      runSkillIntegration(
        baseSkill(root, { action: "uninstall", dryRun: true, targets: ["opencode"] })
      )
    );
    expect(skillUninstall.value).toBe(0);
    expect(JSON.parse(skillUninstall.stdout)[0]).toMatchObject({ result: "removed" });
    expect(skillUninstall.stdout).not.toContain("would remove");
    expect(fs.existsSync(skillDestination)).toBe(true);
  });

  it("returns exit code 1 when uninstall encounters failures", async () => {
    const root = temporary();
    const file = path.join(root, "config.toml");
    const content = 'mcp_servers.tsray.command = "node"\n';
    fs.writeFileSync(file, content);
    const mcp = await capture(() =>
      runMcpIntegration(
        baseMcp(root, { action: "uninstall", configPath: file, dryRun: true })
      )
    );
    expect(mcp.value).toBe(1);
    expect(mcp.stderr).toContain("error:");
    expect(fs.readFileSync(file, "utf8")).toBe(content);

    const longBase = path.join(root, "x".repeat(5000));
    const skill = await capture(() =>
      runSkillIntegration(
        baseSkill(root, { action: "uninstall", directory: longBase, dryRun: true })
      )
    );
    expect(skill.value).toBe(1);
    expect(skill.stderr).toContain("error:");
  });

  it("applies home, env, format, and Antigravity cwd pinning to custom target paths", async () => {
    const root = temporary();
    const optsHome = path.join(root, "options-home");
    const envHome = path.join(root, "env-home");
    const processHome = path.join(root, "process-home");
    const project = path.join(root, "project");
    fs.mkdirSync(optsHome, { recursive: true });
    fs.mkdirSync(envHome, { recursive: true });
    fs.mkdirSync(processHome, { recursive: true });

    await withProcessEnv({ HOME: processHome, USERPROFILE: processHome }, async () => {
      const custom = await capture(() =>
        runMcpIntegration(
          baseMcp(root, {
            home: optsHome,
            targets: ["~/custom.json"],
            format: "opencode",
            env: { PATH: "", HOME: envHome },
          })
        )
      );
      expect(custom.value).toBe(0);
      const customFile = path.join(optsHome, "custom.json");
      expect(fs.existsSync(customFile)).toBe(true);
      expect(fs.existsSync(path.join(envHome, "custom.json"))).toBe(false);
      expect(fs.existsSync(path.join(processHome, "custom.json"))).toBe(false);
      expect(
        (readJson(customFile).mcp as { servers?: Record<string, unknown> }).servers?.tsray
      ).toBeDefined();

      const envOnly = await capture(() =>
        runMcpIntegration(
          baseMcp(root, {
            home: undefined,
            targets: ["~/env-only.json"],
            format: "generic",
            env: { PATH: "", HOME: envHome },
          })
        )
      );
      expect(envOnly.value).toBe(0);
      expect(fs.existsSync(path.join(envHome, "env-only.json"))).toBe(true);
      expect(fs.existsSync(path.join(processHome, "env-only.json"))).toBe(false);

      const xdg = path.join(root, "xdg");
      const xdgInstall = await capture(() =>
        runMcpIntegration(
          baseMcp(root, {
            targets: ["opencode"],
            env: { PATH: "", HOME: envHome, XDG_CONFIG_HOME: xdg },
          })
        )
      );
      expect(xdgInstall.value).toBe(0);
      expect(fs.existsSync(path.join(xdg, "opencode", "opencode.json"))).toBe(true);

      const antigravityFile = path.join(project, ".agents", "mcp_config.json");
      const antigravity = await capture(() =>
        runMcpIntegration(
          baseMcp(root, { targets: [antigravityFile], projectRoot: project })
        )
      );
      expect(antigravity.value).toBe(0);
      const entry = (
        readJson(antigravityFile).mcpServers as Record<string, { cwd?: string }>
      ).tsray;
      expect(entry?.cwd).toBe(path.resolve(project));

      const viaConfig = path.join(root, "other-project", ".agents", "mcp_config.json");
      const configRoot = path.dirname(path.dirname(viaConfig));
      const configInstall = await capture(() =>
        runMcpIntegration(
          baseMcp(root, {
            configPath: viaConfig,
            projectRoot: configRoot,
          })
        )
      );
      expect(configInstall.value).toBe(0);
      const configEntry = (
        readJson(viaConfig).mcpServers as Record<string, { cwd?: string }>
      ).tsray;
      expect(configEntry?.cwd).toBe(path.resolve(configRoot));
    });
  });
});
