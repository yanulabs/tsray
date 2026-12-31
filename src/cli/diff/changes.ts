import { getDeadCode, getHotspots } from "../../index/queries.js";
import type { IndexSnapshot } from "../../index/types.js";
import { byFile } from "./compare.js";
import { cycleKey } from "./git.js";
import { metricsOf, summaryOf } from "./snapshot.js";
import type { DiffResult } from "./types.js";

export interface DiffChanges {
  newCycles: string[][];
  resolvedCycles: string[][];
  breakingApi: DiffResult["breaking_api"];
  addedExports: DiffResult["added_exports"];
  newDeadCode: DiffResult["new_dead_code"];
  resolvedDeadCode: DiffResult["resolved_dead_code"];
  newUntestedHotspots: DiffResult["new_untested_hotspots"];
}

export interface DiffMetadata {
  baseRef: string;
  headSha: string;
  root: string;
  gates: string[];
}

export function diffCycles(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): Pick<DiffChanges, "newCycles" | "resolvedCycles"> {
  const baseCycleKeys = new Set(baseSnapshot.moduleCycles.map(cycleKey));
  const headCycleKeys = new Set(headSnapshot.moduleCycles.map(cycleKey));
  return {
    newCycles: headSnapshot.moduleCycles.filter(
      (cycle) => !baseCycleKeys.has(cycleKey(cycle))
    ),
    resolvedCycles: baseSnapshot.moduleCycles.filter(
      (cycle) => !headCycleKeys.has(cycleKey(cycle))
    ),
  };
}

export function diffBreakingApi(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): Pick<DiffChanges, "breakingApi" | "addedExports"> {
  const breakingApi: DiffResult["breaking_api"] = [];
  const addedExports: DiffResult["added_exports"] = [];
  for (const [id, baseSymbol] of baseSnapshot.symbols) {
    if (!baseSymbol.exported || baseSymbol.isTest) continue;
    const headSymbol = headSnapshot.symbols.get(id);
    if (!headSymbol || !headSymbol.exported) {
      breakingApi.push({
        id,
        name: baseSymbol.name,
        kind: baseSymbol.kind,
        file: baseSymbol.file,
        line: baseSymbol.line,
        reason: "removed",
      });
    } else if (headSymbol.sigHash !== baseSymbol.sigHash) {
      breakingApi.push({
        id,
        name: baseSymbol.name,
        kind: baseSymbol.kind,
        file: headSymbol.file,
        line: headSymbol.line,
        reason: "signature_changed",
      });
    }
  }
  for (const [id, headSymbol] of headSnapshot.symbols) {
    if (!headSymbol.exported || headSymbol.isTest) continue;
    if (!baseSnapshot.symbols.get(id)?.exported) {
      addedExports.push({
        id,
        name: headSymbol.name,
        kind: headSymbol.kind,
        file: headSymbol.file,
        line: headSymbol.line,
      });
    }
  }
  return { breakingApi, addedExports };
}

export function diffDeadCode(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): Pick<DiffChanges, "newDeadCode" | "resolvedDeadCode"> {
  const baseDead = getDeadCode(baseSnapshot, false);
  const baseDeadIds = new Set(baseDead.map((symbol) => symbol.id));
  const headDead = getDeadCode(headSnapshot, false);
  const headDeadIds = new Set(headDead.map((symbol) => symbol.id));
  const entry = (symbol: (typeof baseDead)[number]) => ({
    id: symbol.id,
    name: symbol.name,
    kind: symbol.kind,
    file: symbol.file,
    line: symbol.line,
  });
  return {
    newDeadCode: headDead
      .filter((symbol) => !baseDeadIds.has(symbol.id))
      .map(entry),
    resolvedDeadCode: baseDead
      .filter((symbol) => !headDeadIds.has(symbol.id))
      .map(entry),
  };
}

export function diffUntestedHotspots(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): DiffResult["new_untested_hotspots"] {
  const baseUntested = new Set(
    getHotspots(baseSnapshot, 10000)
      .filter((hotspot) => !hotspot.testReachable && hotspot.complexity >= 10)
      .map((hotspot) => hotspot.id)
  );
  return getHotspots(headSnapshot, 10000)
    .filter(
      (hotspot) =>
        !hotspot.testReachable &&
        hotspot.complexity >= 10 &&
        !baseUntested.has(hotspot.id)
    )
    .map((hotspot) => ({
      id: hotspot.id,
      name: hotspot.name,
      complexity: hotspot.complexity,
      file: hotspot.file,
      line: hotspot.line,
      risk_score: hotspot.riskScore,
    }));
}

export function computeDiffChanges(
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): DiffChanges {
  const { newCycles, resolvedCycles } = diffCycles(baseSnapshot, headSnapshot);
  const { breakingApi, addedExports } = diffBreakingApi(baseSnapshot, headSnapshot);
  const { newDeadCode, resolvedDeadCode } = diffDeadCode(baseSnapshot, headSnapshot);
  const newUntestedHotspots = diffUntestedHotspots(baseSnapshot, headSnapshot);
  return {
    newCycles,
    resolvedCycles,
    breakingApi,
    addedExports,
    newDeadCode,
    resolvedDeadCode,
    newUntestedHotspots,
  };
}

export function computeFailedGates(
  gates: readonly string[],
  changes: DiffChanges
): string[] {
  const failedGates: string[] = [];
  if (gates.includes("cycles") && changes.newCycles.length > 0) failedGates.push("cycles");
  if (gates.includes("breaking_api") && changes.breakingApi.length > 0) {
    failedGates.push("breaking_api");
  }
  if (gates.includes("dead_code") && changes.newDeadCode.length > 0) {
    failedGates.push("dead_code");
  }
  if (gates.includes("untested_hotspots") && changes.newUntestedHotspots.length > 0) {
    failedGates.push("untested_hotspots");
  }
  return failedGates;
}

export function assembleDiffResult(
  meta: DiffMetadata,
  baseSnapshot: IndexSnapshot,
  headSnapshot: IndexSnapshot
): DiffResult {
  const changes = computeDiffChanges(baseSnapshot, headSnapshot);
  const result: DiffResult = {
    base_ref: meta.baseRef,
    head_ref: meta.headSha,
    root: meta.root,
    gates: meta.gates,
    failed_gates: computeFailedGates(meta.gates, changes),
    new_cycles: changes.newCycles,
    resolved_cycles: changes.resolvedCycles,
    breaking_api: changes.breakingApi.sort(byFile),
    added_exports: changes.addedExports.sort(byFile),
    new_dead_code: changes.newDeadCode.sort(byFile),
    resolved_dead_code: changes.resolvedDeadCode.sort(byFile),
    new_untested_hotspots: changes.newUntestedHotspots.sort(
      (a, b) => b.risk_score - a.risk_score
    ),
    metrics: {
      base: metricsOf(baseSnapshot),
      head: metricsOf(headSnapshot),
    },
    head_prod_errors: headSnapshot.prodErrors.length,
    base_prod_errors: baseSnapshot.prodErrors.length,
    base: summaryOf(baseSnapshot),
    head: summaryOf(headSnapshot),
  };
  Object.defineProperty(result, "indexMetrics", {
    value: { base: baseSnapshot.projectMetrics, head: headSnapshot.projectMetrics },
    enumerable: false,
  });
  return result;
}
