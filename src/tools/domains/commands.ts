import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TsrayConfig } from "../../index/types.js";
import {
  detectLintRunner,
  detectTestRunner,
  detectTypecheckRunner,
  runCommand,
} from "../runner.js";
import type { CommandResult, RunnerCommand, RunnerScope } from "../runner.js";
import { truncateLog } from "../response.js";
import { numberArg, stringArg, stringArrayArg } from "../shared/args.js";
import type { ToolContext } from "../shared/context.js";
import { errorResult, jsonResult } from "../shared/results.js";
import { maxCharsOptional, outputChars } from "../shared/schema.js";

function commandResult(
  runner: string,
  result: CommandResult,
  outputLimit: number,
  maxChars: number
): CallToolResult {
  let streamLimit = outputLimit;
  let payload: Record<string, unknown> = {};
  for (let attempt = 0; attempt < 12; attempt++) {
    const stdout = truncateLog(result.stdout, streamLimit);
    const stderr = truncateLog(result.stderr, streamLimit);
    payload = {
      runner,
      command: result.command,
      exit_code: result.exit_code,
      timed_out: result.timed_out,
      duration_ms: result.duration_ms,
      stdout: stdout.text,
      stderr: stderr.text,
      stdout_original_chars: result.stdout_chars,
      stderr_original_chars: result.stderr_chars,
      truncated: result.truncated || stdout.truncated || stderr.truncated,
    };
    if (!Number.isFinite(maxChars) || JSON.stringify(payload, null, 2).length <= maxChars) {
      break;
    }
    streamLimit = Math.floor(streamLimit / 2);
  }
  return jsonResult(payload, maxChars);
}

const packageFilterArg = z
  .string()
  .min(1)
  .optional()
  .describe("Optional workspace package filter.");

function runnerInputSchema(options: {
  filesDescription?: string;
  timeoutSeconds: number;
}): Record<string, z.ZodTypeAny> {
  return {
    ...(options.filesDescription
      ? {
          files: z
            .array(z.string().min(1))
            .max(50)
            .optional()
            .describe(options.filesDescription),
        }
      : {}),
    package: packageFilterArg,
    timeout_seconds: z.number().int().min(10).max(1800).default(options.timeoutSeconds),
    output_chars: outputChars,
    max_chars: maxCharsOptional,
  };
}

interface RunnerToolOptions {
  name: string;
  description: string;
  errorCode: string;
  timeoutSeconds: number;
  schema: Record<string, z.ZodTypeAny>;
  detect: (root: string, config: TsrayConfig, scope: RunnerScope) => RunnerCommand;
}

function registerRunnerTool(context: ToolContext, options: RunnerToolOptions): void {
  const { controller, register } = context;

  register(options.name, options.description, options.schema, async (args) => {
    const snapshot = await controller.getSnapshot();
    let runner: RunnerCommand;
    try {
      runner = options.detect(snapshot.root, controller.indexer.config, {
        files: stringArrayArg(args, "files"),
        pkg: stringArg(args, "package"),
      });
    } catch (error) {
      return errorResult({
        error: "invalid_runner_scope",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (!runner.available || !runner.command) {
      return errorResult({
        error: options.errorCode,
        hint: runner.hint,
        source: runner.source,
      });
    }
    const result = await runCommand(
      snapshot.root,
      runner.command,
      numberArg(args, "timeout_seconds", options.timeoutSeconds) * 1000
    );
    return {
      ...commandResult(
        runner.source,
        result,
        numberArg(args, "output_chars", 12_000),
        numberArg(args, "max_chars", 30_000)
      ),
      ...(result.exit_code === 0 && !result.timed_out ? {} : { isError: true }),
    };
  });
}

export function registerCommandTools(context: ToolContext): void {
  registerRunnerTool(context, {
    name: "run_tests",
    description:
      "Run the project's configured test runner with bounded stdout/stderr. Optionally target specific test files or a workspace package.",
    errorCode: "test_runner_not_found",
    timeoutSeconds: 900,
    schema: runnerInputSchema({
      filesDescription: "Optional repo-relative test file paths to run.",
      timeoutSeconds: 900,
    }),
    detect: (root, config, scope) => detectTestRunner(root, config, scope),
  });

  registerRunnerTool(context, {
    name: "run_typecheck",
    description:
      "Run the project's type checker (tsc --noEmit by default) with bounded stdout/stderr.",
    errorCode: "typecheck_runner_not_found",
    timeoutSeconds: 900,
    schema: runnerInputSchema({ timeoutSeconds: 900 }),
    detect: (root, config, scope) => detectTypecheckRunner(root, config, { pkg: scope.pkg }),
  });

  registerRunnerTool(context, {
    name: "run_lint",
    description:
      "Run the project's configured linter with bounded stdout/stderr. Optionally target specific files or a workspace package.",
    errorCode: "lint_runner_not_found",
    timeoutSeconds: 600,
    schema: runnerInputSchema({
      filesDescription: "Optional repo-relative file paths to lint.",
      timeoutSeconds: 600,
    }),
    detect: (root, config, scope) => detectLintRunner(root, config, scope),
  });
}
