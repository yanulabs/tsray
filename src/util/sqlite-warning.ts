// Node emits an ExperimentalWarning the first time `node:sqlite` is loaded.
// tsray intentionally depends on it, so filter only that warning while leaving
// all other process warnings intact. Import this module before `node:sqlite`.
const originalEmitWarning = process.emitWarning;

function warningType(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  if (
    first !== null &&
    typeof first === "object" &&
    "type" in first &&
    typeof (first as { type?: unknown }).type === "string"
  ) {
    return (first as { type: string }).type;
  }
  return undefined;
}

process.emitWarning = function emitWarningWithoutSqliteExperimental(
  warning: string | Error,
  ...args: unknown[]
): void {
  const message = typeof warning === "string" ? warning : warning.message;
  if (
    warningType(args) === "ExperimentalWarning" &&
    message.includes("SQLite") &&
    message.includes("experimental feature")
  ) {
    return;
  }
  (originalEmitWarning as (...callArgs: unknown[]) => void).call(
    process,
    warning,
    ...args
  );
} as typeof process.emitWarning;
