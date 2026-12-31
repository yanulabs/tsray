import type { ConfigFormat, ConfigLocation } from "./types.js";
import { readText, writablePath } from "./fs.js";
import { hasCodex } from "./codex.js";
import { hasJson, loadJson } from "./json.js";

export function inferConfigFormat(file: string): ConfigFormat {
  const normalized = file.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (/^opencode\.jsonc?$/.test(base)) return "opencode";
  if (base === "config.toml") return "codex";
  if (base === "mcp_config.json") return "antigravity";
  if (base === ".mcp.json" || base === ".claude.json" || base === "claude.json") return "claude";
  if (/(^|\/)\.cursor\//.test(normalized)) return "cursor";
  if (/(^|\/)\.gemini\//.test(normalized)) return "gemini";
  if (/(^|\/)\.agents\//.test(normalized)) return "agents";
  return "generic";
}

export function isMcpConfigured(location: ConfigLocation, name: string): boolean {
  if (location.format === "codex") {
    const file = writablePath(location.path);
    const text = readText(file);
    return text !== null && hasCodex(text, file, name);
  }
  const { data } = loadJson(location.path);
  return hasJson(data, location.format, name);
}
