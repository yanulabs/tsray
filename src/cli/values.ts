export type CliValues = Record<string, string | boolean | undefined>;

export class UsageError extends Error {}

export function stringValue(
  value: string | boolean | undefined
): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function boolValue(value: string | boolean | undefined): boolean {
  return value === true;
}

export function allowErrorsValue(values: CliValues): boolean | undefined {
  if (boolValue(values["allow-errors"])) return true;
  const environment = process.env.TSRAY_ALLOW_ERRORS;
  if (environment === "true") return true;
  if (environment === "false") return false;
  return undefined;
}
