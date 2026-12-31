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

const BARE_KEY_CHAR = /^[A-Za-z0-9_-]$/;

function isTomlSpace(char: string | undefined): boolean {
  return char === " " || char === "\t";
}

export function splitTomlKey(raw: string): string[] | null {
  const parts: string[] = [];
  let index = 0;
  const skipWhitespace = (): void => {
    while (index < raw.length && isTomlSpace(raw[index])) index++;
  };
  skipWhitespace();
  if (index === raw.length) return null;
  while (index < raw.length) {
    const quote = raw[index];
    let part = "";
    if (quote === '"' || quote === "'") {
      const basic = quote === '"';
      index++;
      let closed = false;
      while (index < raw.length) {
        const char = raw[index]!;
        if (basic && char === "\\") {
          index++;
          if (index >= raw.length) return null;
          part += raw[index]!;
          index++;
          continue;
        }
        if (char === quote) {
          closed = true;
          index++;
          break;
        }
        if (char === "\n" || char === "\r") return null;
        part += char;
        index++;
      }
      if (!closed) return null;
    } else if (quote !== undefined && BARE_KEY_CHAR.test(quote)) {
      while (index < raw.length && BARE_KEY_CHAR.test(raw[index]!)) {
        part += raw[index]!;
        index++;
      }
    } else {
      return null;
    }
    parts.push(part);
    skipWhitespace();
    if (index === raw.length) break;
    if (raw[index] !== ".") return null;
    index++;
    skipWhitespace();
    if (index === raw.length) return null;
  }
  return parts.length > 0 ? parts : null;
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
  if (!path) return null;
  return path;
}

type MultilineString = '"""' | "'''" | null;

function scanMultilineString(line: string, initial: MultilineString): MultilineString {
  let state = initial;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (state === '"""') {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"' && line.startsWith('"""', index)) {
        state = null;
        index += 2;
      }
      continue;
    }
    if (state === "'''") {
      if (char === "'" && line.startsWith("'''", index)) {
        state = null;
        index += 2;
      }
      continue;
    }
    if (char === "#") break;
    if (char === '"') {
      if (line.startsWith('"""', index)) {
        state = '"""';
        index += 2;
        continue;
      }
      index++;
      while (index < line.length) {
        const inner = line[index]!;
        if (inner === "\\") {
          index += 2;
          continue;
        }
        if (inner === '"') break;
        index++;
      }
      continue;
    }
    if (char === "'") {
      if (line.startsWith("'''", index)) {
        state = "'''";
        index += 2;
        continue;
      }
      index++;
      while (index < line.length && line[index] !== "'") index++;
    }
  }
  return state;
}

export function codexMatches(header: string[], name: string): boolean {
  return header.length >= 2 && header[0] === "mcp_servers" && header[1] === name;
}

export function codexBlocks(lines: string[], name: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let multiline: MultilineString = null;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (multiline === null) {
      const header = tomlHeaderPath(line);
      if (header && codexMatches(header, name)) {
        let end = index + 1;
        let blockMultiline: MultilineString = null;
        while (end < lines.length) {
          const next = lines[end]!;
          if (blockMultiline === null && tomlHeaderPath(next) !== null) break;
          blockMultiline = scanMultilineString(next, blockMultiline);
          end++;
        }
        ranges.push([index, end]);
        index = end;
        multiline = blockMultiline;
        continue;
      }
    }
    multiline = scanMultilineString(line, multiline);
    index++;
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
  let multiline: MultilineString = null;
  for (const line of text.split(/\r?\n/)) {
    const startedInMultiline = multiline !== null;
    multiline = scanMultilineString(line, multiline);
    if (startedInMultiline) continue;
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
    if (!key) continue;
    if (current.length === 0 && key.length === 1 && key[0] === "mcp_servers") return true;
  }
  return false;
}

export function codexHasDottedKey(text: string, name: string): boolean {
  let current: string[] = [];
  let multiline: MultilineString = null;
  for (const line of text.split(/\r?\n/)) {
    const startedInMultiline = multiline !== null;
    multiline = scanMultilineString(line, multiline);
    if (startedInMultiline) continue;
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
    if (!key) continue;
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
