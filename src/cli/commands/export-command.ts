import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  exportDot,
  exportHtml,
  exportJson,
  exportMarkdown,
  exportMermaid,
} from "../../render/exporters.js";
import { openUrl } from "../../mcp/server.js";
import {
  boolValue,
  createContext,
  stringValue,
  UsageError,
  type CliValues,
} from "../command-context.js";

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "project"
  );
}

export type ExportScope = "module" | "file" | "symbol";

export function parseExportScope(
  value: string | boolean | undefined
): ExportScope {
  const scope = stringValue(value) ?? "module";
  if (scope !== "module" && scope !== "file" && scope !== "symbol") {
    throw new UsageError(
      `Invalid --scope: ${scope} (valid scopes: module, file, symbol)`
    );
  }
  return scope;
}

export function parseExportDepth(
  value: string | boolean | undefined
): number {
  const text = stringValue(value);
  if (text === undefined) return 2;
  const depth = Number(text);
  if (text.trim() === "" || !Number.isInteger(depth) || depth <= 0) {
    throw new UsageError(
      `Invalid --depth: ${text} (must be a positive integer)`
    );
  }
  return depth;
}

export function handleExport(rest: string[], values: CliValues): void {
  const format = rest[0];
  const target = rest[1] ?? ".";
  if (!format) {
    throw new UsageError(
      "export requires a format: html, md, dot, mermaid, or json"
    );
  }
  const scope = parseExportScope(values.scope);
  const depth = parseExportDepth(values.depth);
  const { indexer, store } = createContext(target, values);
  try {
    const snapshot = indexer.buildIndex({ fullDiagnostics: true });
    let content: string;
    const root = stringValue(values.root);
    switch (format) {
      case "html":
        content = exportHtml(snapshot, store, { live: false });
        break;
      case "md":
        content = exportMarkdown(snapshot, store);
        break;
      case "dot":
        content = exportDot(snapshot, { scope, root, depth });
        break;
      case "mermaid":
        content = exportMermaid(snapshot, { scope, root, depth });
        break;
      case "json":
        content = exportJson(snapshot, store);
        break;
      default:
        throw new UsageError(`Unsupported export format: ${format}`);
    }

    const out = stringValue(values.out);
    let outputPath: string | null = out ? path.resolve(out) : null;
    if (!out && boolValue(values.open) && format === "html") {
      outputPath = path.join(
        os.tmpdir(),
        `tsray-${slug(indexer.projectId)}-report.html`
      );
    }
    if (outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, content, "utf8");
      if (boolValue(values.open)) {
        openUrl(`file://${outputPath}`, (message) =>
          process.stderr.write(`[tsray] ${message}\n`)
        );
      }
      process.stderr.write(`${outputPath}\n`);
    } else {
      process.stdout.write(content);
    }
    if (snapshot.prodErrors.length > 0) {
      process.stderr.write(
        `[tsray] exported with ${snapshot.prodErrors.length} production TypeScript error(s)\n`
      );
    }
  } finally {
    store.close();
  }
}
