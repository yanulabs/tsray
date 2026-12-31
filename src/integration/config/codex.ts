import { parse as parseToml } from "smol-toml";
import { ConfigError, type JsonObject, type McpCommand } from "./types.js";
import { readText, writablePath } from "./fs.js";
import { isObject } from "./json.js";

function findUnquotedEquals(line: string): number {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\" && quote === '"') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#") return -1;
    if (char === "=") return index;
  }
  return -1;
}

export function splitTomlKey(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const char of raw.trim()) {
    if (quote) {
      if (escaped) {
        current += char;
        escaped = false;
      } else if (char === "\\" && quote === '"') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ".") {
      parts.push(current.trim());
      current = "";
    } else if (!/\s/.test(char)) {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts;
}

export function tomlHeaderPath(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const arrayTable = trimmed.startsWith("[[");
  let index = arrayTable ? 2 : 1;
  let content = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let closed = false;
  for (; index < trimmed.length; index++) {
    const char = trimmed[index]!;
    if (quote) {
      content += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\" && quote === '"') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      content += char;
      continue;
    }
    if (char === "]") {
      if (arrayTable) {
        if (trimmed[index + 1] !== "]") return null;
        index += 2;
      } else {
        index += 1;
      }
      closed = true;
      break;
    }
    content += char;
  }
  if (!closed || quote) return null;
  if (!/^\s*(?:#.*)?$/.test(trimmed.slice(index))) return null;
  const path = splitTomlKey(content);
  if (path.length === 0 || path.some((part) => part.length === 0)) return null;
  return path;
}

export function codexMatches(header: string[], name: string): boolean {
  return header.length >= 2 && header[0] === "mcp_servers" && header[1] === name;
}

export function codexBlocks(lines: string[], name: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < lines.length) {
    const header = tomlHeaderPath(lines[index]!);
    if (!header || !codexMatches(header, name)) {
      index++;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && tomlHeaderPath(lines[end]!) === null) end++;
    ranges.push([index, end]);
    index = end;
  }
  return ranges;
}

export function removeCodexBlocks(text: string, name: string, file = "<config>"): string {
  const lines = text.split(/\r?\n/);
  const ranges = codexBlocks(lines, name);
  if (ranges.length === 0 && text.trim() !== "" && hasCodex(text, file, name)) {
    throw new ConfigError(`${file}: mcp_servers.${name} is defined as an inline or dotted key; remove it manually`);
  }
  for (const [start, end] of ranges.reverse()) lines.splice(start, end - start);
  const after = lines.join("\n");
  if (after.trim() !== "") {
    const parsed = parseTomlConfig(after, file);
    const servers = parsed.mcp_servers;
    if (isObject(servers) && name in servers) {
      throw new ConfigError(`${file}: mcp_servers.${name} is defined as an inline or dotted key; remove it manually`);
    }
  }
  return after;
}

export function parseTomlConfig(text: string, file: string): JsonObject {
  try {
    const parsed = parseToml(text);
    if (!isObject(parsed)) throw new ConfigError(`${file}: TOML root must be a table`);
    return parsed;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${file}: invalid TOML: ${String(error)}`);
  }
}

export function hasCodex(text: string, file: string, name: string): boolean {
  const data = parseTomlConfig(text, file);
  const servers = data.mcp_servers;
  return isObject(servers) && name in servers;
}

export function tomlString(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (char === "\b") out += "\\b";
    else if (char === "\t") out += "\\t";
    else if (char === "\n") out += "\\n";
    else if (char === "\f") out += "\\f";
    else if (char === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += char;
  }
  return `${out}"`;
}

export function renderCodex(name: string, command: McpCommand): string {
  const lines = [
    `[mcp_servers.${tomlString(name)}]`,
    `command = ${tomlString(command.command)}`,
  ];
  if (command.args.length > 0) {
    lines.push(`args = [${command.args.map(tomlString).join(", ")}]`);
  }
  if (command.cwd) {
    lines.push(`cwd = ${tomlString(command.cwd)}`);
  }
  return lines.join("\n");
}

export function codexHasInlineTable(text: string): boolean {
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const header = tomlHeaderPath(line);
    if (header) {
      current = header;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equals = findUnquotedEquals(trimmed);
    if (equals < 0) continue;
    const key = splitTomlKey(trimmed.slice(0, equals));
    if (current.length === 0 && key.length === 1 && key[0] === "mcp_servers") return true;
  }
  return false;
}

export function codexHasDottedKey(text: string, name: string): boolean {
  let current: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const header = tomlHeaderPath(line);
    if (header) {
      current = header;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const equals = findUnquotedEquals(trimmed);
    if (equals < 0) continue;
    const key = splitTomlKey(trimmed.slice(0, equals));
    const full = [...current, ...key];
    if (full[0] !== "mcp_servers" || full.length < 2 || full[1] !== name) continue;
    if (current.length >= 2 && current[0] === "mcp_servers" && current[1] === name) continue;
    return true;
  }
  return false;
}

export function installCodex(file: string, name: string, command: McpCommand): { before: string; after: string } {
  const resolved = writablePath(file);
  const before = readText(resolved) ?? "";
  if (codexHasInlineTable(before)) {
    throw new ConfigError(`${resolved}: mcp_servers is an inline table; edit it manually`);
  }
  if (codexHasDottedKey(before, name)) {
    throw new ConfigError(`${resolved}: mcp_servers.${name} is a dotted key; edit it manually`);
  }
  const trimmed = removeCodexBlocks(before, name, resolved).trimEnd();
  const block = renderCodex(name, command);
  const after = `${trimmed ? `${trimmed}\n\n` : ""}${block}\n`;
  const parsed = parseTomlConfig(after, resolved);
  const servers = parsed.mcp_servers;
  if (!isObject(servers) || !(name in servers)) {
    throw new ConfigError(`${resolved}: generated TOML is missing mcp_servers.${name}`);
  }
  return { before, after };
}
