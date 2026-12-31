import { IndexController } from "../../index/watch.js";
import { startServe } from "../../mcp/server.js";
import {
  boolValue,
  createContext,
  stringValue,
  UsageError,
  type CliValues,
} from "../command-context.js";

export interface ServeSettings {
  logLevel: "off" | "error" | "info";
  port: number;
  portRange: number;
}

export function parseServeSettings(values: CliValues): ServeSettings {
  const logLevel =
    stringValue(values["log-level"]) ?? process.env.TSRAY_LOG_LEVEL ?? "info";
  if (logLevel !== "off" && logLevel !== "error" && logLevel !== "info") {
    throw new UsageError(`Invalid --log-level: ${logLevel}`);
  }
  const portText =
    stringValue(values.port) ?? process.env.TSRAY_PORT ?? "4321";
  const port = Number(portText);
  if (
    portText.trim() === "" ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  ) {
    throw new UsageError(`Invalid port: ${portText}`);
  }
  const portRangeText =
    stringValue(values["port-range"]) ?? process.env.TSRAY_PORT_RANGE ?? "100";
  const portRange = Number(portRangeText);
  if (
    portRangeText.trim() === "" ||
    !Number.isInteger(portRange) ||
    portRange < 0
  ) {
    throw new UsageError(`Invalid port range: ${portRangeText}`);
  }
  return { logLevel, port, portRange };
}

export async function handleServe(
  rest: string[],
  values: CliValues
): Promise<void> {
  const target = rest[0] ?? ".";
  const { logLevel, port, portRange } = parseServeSettings(values);
  const { indexer, store } = createContext(target, values);
  const log = (message: string): void => {
    if (logLevel === "off") return;
    if (logLevel === "error" && !/error|failed|warning/i.test(message)) return;
    process.stderr.write(`${message}\n`);
  };
  const controller = new IndexController(indexer, store, log);
  try {
    await startServe(controller, store, {
      host: stringValue(values.host) ?? process.env.TSRAY_HOST ?? "127.0.0.1",
      port,
      portRange,
      strictPort:
        boolValue(values["strict-port"]) ||
        process.env.TSRAY_STRICT_PORT === "true",
      watch: !boolValue(values["no-watch"]),
      open: boolValue(values.open),
      portFile: stringValue(values["port-file"]) ?? process.env.TSRAY_PORT_FILE,
      logLevel,
    });
  } catch (error) {
    store.close();
    throw error;
  }
}
