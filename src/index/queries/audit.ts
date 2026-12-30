import fs from "node:fs";
import path from "node:path";
import type { HotspotRecord, IndexSnapshot, SymbolRecord } from "../types.js";
import { graphOf } from "./graph-index.js";

export function getHotspots(
  snapshot: IndexSnapshot,
  limit = 25,
  options: { module?: string } = {}
): HotspotRecord[] {
  const graph = graphOf(snapshot);
  const records: HotspotRecord[] = [];

  for (const symbol of snapshot.symbols.values()) {
    if (!symbol.eligible) continue;
    if (options.module !== undefined && symbol.module !== options.module) continue;
    if (!["component", "hook", "function", "method"].includes(symbol.kind)) {
      continue;
    }
    const fanIn = graph.fanIn.get(symbol.id) ?? 0;
    const tested = graph.testReachable.has(symbol.id);
    const riskScore = Number(
      (symbol.complexity * (1 + Math.log2(1 + fanIn)) * (tested ? 1 : 1.8)).toFixed(
        2
      )
    );
    records.push({
      id: symbol.id,
      name: symbol.name,
      kind: symbol.kind,
      module: symbol.module,
      file: symbol.file,
      line: symbol.line,
      loc: symbol.loc,
      complexity: symbol.complexity,
      fanIn,
      testReachable: tested,
      riskScore,
    });
  }

  return records
    .sort((a, b) => b.riskScore - a.riskScore || a.id.localeCompare(b.id))
    .slice(0, limit);
}

const REACT_LIFECYCLE_METHODS = new Set([
  "render",
  "componentDidMount",
  "componentDidUpdate",
  "componentWillUnmount",
  "shouldComponentUpdate",
  "getDerivedStateFromProps",
  "getSnapshotBeforeUpdate",
  "componentDidCatch",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function symbolSourceText(
  snapshot: IndexSnapshot,
  target: SymbolRecord,
  fileLines: Map<string, string[] | null>
): string {
  let lines = fileLines.get(target.file);
  if (lines === undefined) {
    try {
      lines = fs
        .readFileSync(path.join(snapshot.root, target.file), "utf8")
        .split(/\r?\n/);
    } catch {
      lines = null;
    }
    fileLines.set(target.file, lines);
  }
  if (!lines) return target.sourcePreview;
  const start = Math.max(0, target.line - 1);
  const end = Math.min(lines.length, target.endLine);
  if (start >= end) return target.sourcePreview;
  return lines.slice(start, end).join("\n");
}

function memberDeclaredOnTarget(
  memberName: string,
  target: SymbolRecord,
  childrenByParent: ReadonlyMap<string, SymbolRecord[]>,
  snapshot: IndexSnapshot,
  fileLines: Map<string, string[] | null>
): boolean {
  const targetChildren = childrenByParent.get(target.id);
  if (targetChildren?.some((child) => child.name === memberName)) return true;
  const pattern = new RegExp(`\\b${escapeRegExp(memberName)}\\b`);
  return pattern.test(symbolSourceText(snapshot, target, fileLines));
}

function collectImplementedTargets(
  symbolId: string,
  implementedTargets: ReadonlyMap<string, string[]>,
  symbols: ReadonlyMap<string, SymbolRecord>,
  cache: Map<string, SymbolRecord[]>
): SymbolRecord[] {
  const cached = cache.get(symbolId);
  if (cached) return cached;
  const targets: SymbolRecord[] = [];
  const seen = new Set<string>([symbolId]);
  const stack = [...(implementedTargets.get(symbolId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const target = symbols.get(id);
    if (target) targets.push(target);
    for (const parent of implementedTargets.get(id) ?? []) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  cache.set(symbolId, targets);
  return targets;
}

export function getDeadCode(
  snapshot: IndexSnapshot,
  includeExported = false
): SymbolRecord[] {
  const graph = graphOf(snapshot);
  const childrenByParent = new Map<string, SymbolRecord[]>();
  for (const symbol of snapshot.symbols.values()) {
    if (!symbol.parentId) continue;
    const list = childrenByParent.get(symbol.parentId) ?? [];
    list.push(symbol);
    childrenByParent.set(symbol.parentId, list);
  }

  const implementedTargets = new Map<string, string[]>();
  for (const edge of snapshot.edges) {
    if (edge.kind !== "implements") continue;
    const list = implementedTargets.get(edge.fromId) ?? [];
    list.push(edge.toId);
    implementedTargets.set(edge.fromId, list);
  }
  const fileLines = new Map<string, string[] | null>();
  const targetCache = new Map<string, SymbolRecord[]>();

  const reachable = new Set<string>();
  const queue: string[] = [];
  const markReachable = (id: string): void => {
    if (reachable.has(id)) return;
    reachable.add(id);
    queue.push(id);
  };

  // Root file nodes too: an entrypoint can invoke project code from module-level
  // statements before any symbol is declared.
  for (const file of snapshot.files.values()) {
    if (file.isEntrypoint || file.isTest) markReachable(`file:${file.path}`);
  }

  for (const symbol of snapshot.symbols.values()) {
    if (symbol.isTest) {
      markReachable(symbol.id);
      continue;
    }
    if (!symbol.eligible) continue;
    if (snapshot.files.get(symbol.file)?.isEntrypoint) markReachable(symbol.id);
    if (symbol.isEntrypoint) markReachable(symbol.id);
    if (!includeExported && symbol.exported) markReachable(symbol.id);
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentSymbol = snapshot.symbols.get(current);
    if (currentSymbol) {
      // Reaching any symbol inside a module means the module's top-level
      // statements execute, keeping module-level references alive.
      markReachable(`file:${currentSymbol.file}`);

      if (currentSymbol.kind === "class" || currentSymbol.kind === "component") {
        const children = childrenByParent.get(currentSymbol.id) ?? [];
        const targets = collectImplementedTargets(
          currentSymbol.id,
          implementedTargets,
          snapshot.symbols,
          targetCache
        );

        for (const child of children) {
          if (child.name === "constructor") {
            markReachable(child.id);
            continue;
          }
          if (
            currentSymbol.kind === "component" &&
            REACT_LIFECYCLE_METHODS.has(child.name)
          ) {
            markReachable(child.id);
            continue;
          }
          if (
            targets.some((target) =>
              memberDeclaredOnTarget(
                child.name,
                target,
                childrenByParent,
                snapshot,
                fileLines
              )
            )
          ) {
            markReachable(child.id);
          }
        }
      }
    }

    for (const edge of graph.outgoing.get(current) ?? []) {
      if (edge.kind === "imports" || edge.kind === "re_exports") continue;
      markReachable(edge.toId);
    }
  }

  return [...snapshot.symbols.values()]
    .filter((symbol) => symbol.eligible && !reachable.has(symbol.id))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}
