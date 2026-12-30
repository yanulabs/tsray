import type {
  EdgeRecord,
  HotspotRecord,
  IndexSnapshot,
  ModuleEdgeSummary,
  ModuleSummary,
} from "../types.js";
import { getHotspots } from "./audit.js";
import { graphOf, isTestPath } from "./graph-index.js";

export function getModuleSummaries(snapshot: IndexSnapshot): ModuleSummary[] {
  return [...graphOf(snapshot).modules.values()].sort(
    (a, b) => b.prodLoc - a.prodLoc || a.name.localeCompare(b.name)
  );
}

export function getModuleEdges(snapshot: IndexSnapshot): ModuleEdgeSummary[] {
  return graphOf(snapshot).moduleEdges;
}

export function getFanCounts(
  snapshot: IndexSnapshot,
  id: string
): { fanIn: number; fanOut: number } {
  const graph = graphOf(snapshot);
  return { fanIn: graph.fanIn.get(id) ?? 0, fanOut: graph.fanOut.get(id) ?? 0 };
}

export function getModuleOverview(
  snapshot: IndexSnapshot,
  moduleName: string
): {
  module: ModuleSummary | null;
  dependencies: ModuleEdgeSummary[];
  hotspots: HotspotRecord[];
  files: Array<{ path: string; loc: number; exports: number; is_test: boolean }>;
} {
  const graph = graphOf(snapshot);
  const module = graph.modules.get(moduleName) ?? null;
  const dependencies = graph.moduleEdges.filter(
    (edge) => edge.from === moduleName || edge.to === moduleName
  );
  const hotspots = getHotspots(snapshot, 20, { module: moduleName });
  const files = [...snapshot.files.values()]
    .filter((file) => file.module === moduleName)
    .map((file) => ({
      path: file.path,
      loc: file.loc,
      exports: file.exports,
      is_test: file.isTest,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { module, dependencies, hotspots, files };
}

function buildAdjacency(
  edges: ReadonlyArray<{ from: string; to: string }>
): {
  outgoing: Map<string, Set<string>>;
  incoming: Map<string, Set<string>>;
} {
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    let out = outgoing.get(edge.from);
    if (!out) {
      out = new Set<string>();
      outgoing.set(edge.from, out);
    }
    out.add(edge.to);
    let inc = incoming.get(edge.to);
    if (!inc) {
      inc = new Set<string>();
      incoming.set(edge.to, inc);
    }
    inc.add(edge.from);
  }
  return { outgoing, incoming };
}

function selectReachable(options: {
  root?: string;
  depth: number;
  direction: "out" | "in" | "both";
  all: Iterable<string>;
  hasNode: (id: string) => boolean;
  outgoing: ReadonlyMap<string, Set<string>>;
  incoming: ReadonlyMap<string, Set<string>>;
}): Set<string> {
  const selected = new Set<string>();
  if (options.root) {
    if (!options.hasNode(options.root)) return selected;
    selected.add(options.root);
    let frontier = [options.root];
    for (let level = 0; level < options.depth && frontier.length > 0; level++) {
      const next: string[] = [];
      for (const current of frontier) {
        if (options.direction !== "in") {
          for (const other of options.outgoing.get(current) ?? []) {
            if (selected.has(other)) continue;
            selected.add(other);
            next.push(other);
          }
        }
        if (options.direction !== "out") {
          for (const other of options.incoming.get(current) ?? []) {
            if (selected.has(other)) continue;
            selected.add(other);
            next.push(other);
          }
        }
      }
      frontier = next;
    }
  } else {
    for (const id of options.all) selected.add(id);
  }
  return selected;
}

export function getDependencyGraph(
  snapshot: IndexSnapshot,
  options: {
    root?: string;
    depth?: number;
    scope?: "module" | "file";
    direction?: "out" | "in" | "both";
  } = {}
): {
  scope: "module" | "file";
  nodes: Array<{
    id: string;
    label: string;
    module: string;
    fan_in: number;
    fan_out: number;
    loc?: number;
  }>;
  edges: Array<{ from: string; to: string; weight: number }>;
  rank: Array<{ id: string; fan_in: number; fan_out: number }>;
} {
  const scope = options.scope ?? "module";
  const requestedDepth = options.depth ?? 2;
  const depth = Number.isFinite(requestedDepth)
    ? Math.min(Math.max(requestedDepth, 1), 10)
    : 2;
  const direction = options.direction ?? "both";

  if (scope === "file") {
    const isTestFile = (file: string): boolean =>
      snapshot.files.get(file)?.isTest ?? isTestPath(file);
    const isKnownFile = (file: string): boolean =>
      snapshot.files.has(file) && !isTestFile(file);
    const aggregated = new Map<string, { from: string; to: string; weight: number }>();
    for (const edge of snapshot.fileImports) {
      if (edge.isTest || isTestFile(edge.fromFile) || isTestFile(edge.toFile)) {
        continue;
      }
      const key = `${edge.fromFile}\u0000${edge.toFile}`;
      const existing = aggregated.get(key);
      if (existing) {
        existing.weight++;
      } else {
        aggregated.set(key, {
          from: edge.fromFile,
          to: edge.toFile,
          weight: 1,
        });
      }
    }
    const fileEdges = [...aggregated.values()];
    const { outgoing, incoming } = buildAdjacency(fileEdges);
    const fanIn = new Map<string, number>();
    const fanOut = new Map<string, number>();
    for (const edge of fileEdges) {
      fanOut.set(edge.from, (fanOut.get(edge.from) ?? 0) + 1);
      fanIn.set(edge.to, (fanIn.get(edge.to) ?? 0) + 1);
    }
    const knownFiles: string[] = [];
    for (const file of snapshot.files.values()) {
      if (!isTestFile(file.path)) knownFiles.push(file.path);
    }
    const selected = selectReachable({
      root: options.root,
      depth,
      direction,
      all: knownFiles,
      hasNode: isKnownFile,
      outgoing,
      incoming,
    });
    const nodes = [...selected].map((file) => {
      const record = snapshot.files.get(file);
      return {
        id: file,
        label: file,
        module: record?.module ?? "unknown",
        fan_in: fanIn.get(file) ?? 0,
        fan_out: fanOut.get(file) ?? 0,
        loc: record?.loc ?? 0,
      };
    });
    const edges = fileEdges.filter(
      (edge) => selected.has(edge.from) && selected.has(edge.to)
    );
    return {
      scope,
      nodes,
      edges,
      rank: nodes
        .map((node) => ({
          id: node.id,
          fan_in: node.fan_in,
          fan_out: node.fan_out,
        }))
        .sort((a, b) => b.fan_in - a.fan_in || a.id.localeCompare(b.id)),
    };
  }

  const summaries = graphOf(snapshot).modules;
  const moduleEdges = getModuleEdges(snapshot);
  const { outgoing, incoming } = buildAdjacency(moduleEdges);
  const selected = selectReachable({
    root: options.root,
    depth,
    direction,
    all: snapshot.modules,
    hasNode: (module) => summaries.has(module),
    outgoing,
    incoming,
  });
  const nodes = [...selected].map((module) => {
    const summary = summaries.get(module);
    return {
      id: module,
      label: module,
      module,
      fan_in: summary?.fanIn ?? 0,
      fan_out: summary?.fanOut ?? 0,
      loc: summary?.prodLoc ?? 0,
    };
  });
  const edges = moduleEdges
    .filter((edge) => selected.has(edge.from) && selected.has(edge.to))
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      weight: Math.max(1, edge.imports + edge.symbols),
    }));
  return {
    scope,
    nodes,
    edges,
    rank: nodes
      .map((node) => ({
        id: node.id,
        fan_in: node.fan_in,
        fan_out: node.fan_out,
      }))
      .sort((a, b) => b.fan_in - a.fan_in || a.id.localeCompare(b.id)),
  };
}

export function explainDependency(
  snapshot: IndexSnapshot,
  from: string,
  to: string,
  options: { includeTests?: boolean } = {}
): {
  from: string;
  to: string;
  file_imports: Array<{
    file: string;
    line: number;
    target: string;
    specifier: string;
    type_only: boolean;
  }>;
  symbol_edges: EdgeRecord[];
  symbols: Array<{
    id: string;
    name: string;
    kind: string;
    file: string;
    line: number;
  }>;
} {
  const fileImports = snapshot.fileImports
    .filter(
      (edge) =>
        edge.fromModule === from &&
        edge.toModule === to &&
        (options.includeTests || !edge.isTest)
    )
    .map((edge) => ({
      file: edge.fromFile,
      line: edge.line,
      target: edge.toFile,
      specifier: edge.specifier,
      type_only: edge.typeOnly,
    }));
  const symbolEdges = snapshot.edges.filter((edge) => {
    const source = snapshot.symbols.get(edge.fromId);
    const target = snapshot.symbols.get(edge.toId);
    if (!source || !target) return false;
    if (!options.includeTests && (source.isTest || target.isTest)) return false;
    return (
      source.module === from &&
      target.module === to &&
      edge.kind !== "imports" &&
      edge.kind !== "re_exports"
    );
  });
  const seenSymbols = new Set<string>();
  const symbols: Array<{
    id: string;
    name: string;
    kind: string;
    file: string;
    line: number;
  }> = [];
  for (const edge of symbolEdges) {
    const symbol = snapshot.symbols.get(edge.toId);
    if (!symbol || seenSymbols.has(symbol.id)) continue;
    seenSymbols.add(symbol.id);
    symbols.push({
      id: symbol.id,
      name: symbol.name,
      kind: symbol.kind,
      file: symbol.file,
      line: symbol.line,
    });
  }
  return {
    from,
    to,
    file_imports: fileImports.sort(
      (a, b) => a.file.localeCompare(b.file) || a.line - b.line
    ),
    symbol_edges: symbolEdges,
    symbols,
  };
}
