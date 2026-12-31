import { collectRuntimeIssues } from "./runtime-check-dom.js";

export interface RuntimeViewport {
  name: string;
  width: number;
  height: number;
}

export type RuntimeWaitUntil = "load" | "domcontentloaded" | "networkidle";

export interface RuntimeCheckOptions {
  waitUntil?: RuntimeWaitUntil;
  waitForSelector?: string;
  timeoutMs?: number;
}

export interface RuntimeCheckIssue {
  viewport: string;
  type: string;
  selector: string;
  details: string;
}

export interface RuntimeCheckResult {
  ok: boolean;
  issue_count: number;
  issues: RuntimeCheckIssue[];
  error?: string;
}

export interface RuntimePage {
  goto(
    url: string,
    options: { waitUntil: RuntimeWaitUntil; timeout: number }
  ): Promise<unknown>;
  waitForSelector?(
    selector: string,
    options: { timeout: number }
  ): Promise<unknown>;
  evaluate<TArgument, TResult>(
    pageFunction: (argument: TArgument) => TResult,
    argument: TArgument
  ): Promise<TResult>;
  close(): Promise<void>;
}

export interface RuntimeContext {
  newPage(): Promise<RuntimePage>;
  close(): Promise<void>;
}

export interface RuntimeBrowser {
  newContext(options: { viewport: { width: number; height: number } }): Promise<RuntimeContext>;
  close(): Promise<void>;
}

export interface PlaywrightModule {
  chromium: {
    launch(options: { headless: boolean }): Promise<RuntimeBrowser>;
  };
}

export interface NormalizedRuntimeOptions {
  waitUntil: RuntimeWaitUntil;
  timeoutMs: number;
  waitForSelector?: string;
}

const DEFAULT_VIEWPORTS: RuntimeViewport[] = [
  { name: "mobile", width: 375, height: 812 },
  { name: "desktop", width: 1440, height: 900 },
];

const DEFAULT_WAIT_UNTIL: RuntimeWaitUntil = "networkidle";
const DEFAULT_TIMEOUT_MS = 30_000;

export function normalizeRuntimeOptions(
  options: RuntimeCheckOptions = {}
): NormalizedRuntimeOptions {
  const waitUntil: RuntimeWaitUntil = options.waitUntil ?? DEFAULT_WAIT_UNTIL;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1000, Math.min(120_000, Math.trunc(options.timeoutMs!)))
    : DEFAULT_TIMEOUT_MS;
  return { waitUntil, timeoutMs, waitForSelector: options.waitForSelector };
}

export function formatRuntimeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function runtimeFailureResult(error: string): RuntimeCheckResult {
  return {
    ok: false,
    issue_count: 0,
    issues: [],
    error,
  };
}

export async function loadPlaywright(): Promise<
  { playwright: PlaywrightModule } | { error: string }
> {
  const moduleName = "playwright";
  try {
    return { playwright: (await import(moduleName)) as PlaywrightModule };
  } catch {
    return {
      error:
        "Playwright is not installed. Install it with 'npm i -D playwright' to enable runtime layout checks.",
    };
  }
}

export async function launchRuntimeBrowser(
  playwright: PlaywrightModule
): Promise<{ browser: RuntimeBrowser } | { error: string }> {
  try {
    return { browser: await playwright.chromium.launch({ headless: true }) };
  } catch (error) {
    return {
      error: `Playwright could not launch Chromium: ${formatRuntimeError(
        error
      )}. Install browsers with 'npx playwright install chromium'.`,
    };
  }
}

export async function runViewportCheck(
  browser: RuntimeBrowser,
  url: string,
  viewport: RuntimeViewport,
  settings: NormalizedRuntimeOptions,
  issues: RuntimeCheckIssue[]
): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
  });
  let page: RuntimePage | null = null;
  try {
    page = await context.newPage();
    await page.goto(url, {
      waitUntil: settings.waitUntil,
      timeout: settings.timeoutMs,
    });
    if (settings.waitForSelector && page.waitForSelector) {
      await page.waitForSelector(settings.waitForSelector, {
        timeout: settings.timeoutMs,
      });
    }

    const found = await page.evaluate(collectRuntimeIssues, viewport.name);
    for (const issue of found) {
      issues.push({
        viewport: issue.viewport ?? viewport.name,
        type: issue.type ?? "UNKNOWN",
        selector: issue.selector ?? "",
        details: issue.details ?? "",
      });
    }
  } catch (error) {
    issues.push({
      viewport: viewport.name,
      type: "VIEWPORT_CHECK_FAILED",
      selector: "body",
      details: formatRuntimeError(error),
    });
  } finally {
    if (page) await page.close().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

/**
 * Optional Playwright pass. Static CSS analysis cannot see Tailwind, CSS-in-JS,
 * or runtime state; this checks the rendered page instead. Playwright stays an
 * optional peer dependency and is loaded lazily.
 */
export async function runRuntimeCheck(
  url: string,
  viewports: RuntimeViewport[] = DEFAULT_VIEWPORTS,
  options: RuntimeCheckOptions = {}
): Promise<RuntimeCheckResult> {
  const settings = normalizeRuntimeOptions(options);
  const loaded = await loadPlaywright();
  if ("error" in loaded) return runtimeFailureResult(loaded.error);

  const launched = await launchRuntimeBrowser(loaded.playwright);
  if ("error" in launched) return runtimeFailureResult(launched.error);

  const issues: RuntimeCheckIssue[] = [];
  try {
    for (const viewport of viewports) {
      await runViewportCheck(
        launched.browser,
        url,
        viewport,
        settings,
        issues
      );
    }
  } finally {
    await launched.browser.close().catch(() => undefined);
  }

  return {
    ok: issues.length === 0,
    issue_count: issues.length,
    issues,
  };
}
