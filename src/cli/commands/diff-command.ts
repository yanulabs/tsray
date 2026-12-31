import {
  GitDiffError,
  InvalidDiffGateError,
  diffMarkdown,
  runArchitecturalDiff,
} from "../diff.js";
import {
  boolValue,
  stringValue,
  UsageError,
  type CliValues,
} from "../command-context.js";

export type DiffFormat = "md" | "json";

export function parseDiffFormat(
  value: string | boolean | undefined
): DiffFormat {
  const format = stringValue(value) ?? "json";
  if (format !== "md" && format !== "json") {
    throw new UsageError(
      `Invalid --format: ${format} (valid formats: md, json)`
    );
  }
  return format;
}

export function handleDiff(rest: string[], values: CliValues): void {
  const baseRef = rest[0] ?? "HEAD";
  const target = rest[1] ?? ".";
  const format = parseDiffFormat(values.format);
  const gates = (stringValue(values["fail-on"]) ?? "")
    .split(",")
    .map((gate) => gate.trim())
    .filter(Boolean);
  try {
    const result = runArchitecturalDiff(target, baseRef, gates, {
      tsconfig: stringValue(values.tsconfig),
      workspace: boolValue(values.workspace),
      workspaceScope: boolValue(values["all-configs"]) ? false : undefined,
    });
    process.stdout.write(
      format === "md"
        ? diffMarkdown(result)
        : `${JSON.stringify(result, null, 2)}\n`
    );
    process.exitCode = result.failed_gates.length > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof InvalidDiffGateError) {
      process.stderr.write(`[tsray] ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    if (error instanceof GitDiffError) {
      process.stderr.write(`[tsray] git error: ${error.message}\n`);
      process.exitCode = 2;
      return;
    }
    throw error;
  }
}
