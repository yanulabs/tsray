import * as csstree from "css-tree";
import type { CssNode, PseudoClassSelector, Selector } from "css-tree";
import { classNamesMatch } from "./class-names.js";
import { normalizeCssFilePath } from "./paths.js";
import { normalizePropertyName } from "./property-name.js";
import { compareSpecificity } from "./selectors.js";
import type { CssAnalysis, CssSpecificity } from "./types.js";

function matchesCssFile(candidate: string | null, fileFilter?: string, root?: string): boolean {
  if (!fileFilter) return true;
  if (!candidate) return false;
  const filter = normalizeCssFilePath(fileFilter, root);
  if (!filter) return true;
  const normalized = normalizeCssFilePath(candidate, root);
  return normalized === filter || normalized.endsWith(`/${filter}`);
}

interface CascadeCandidate {
  important: boolean;
  layerOrder: number | null;
  specificity: CssSpecificity;
  fileOrder: number;
  sourceOrder: number;
  ruleId: number;
}

function compareCascade(a: CascadeCandidate, b: CascadeCandidate): number {
  if (a.important !== b.important) return a.important ? 1 : -1;

  const aLayered = a.layerOrder !== null;
  const bLayered = b.layerOrder !== null;
  if (a.important) {
    // Important declarations reverse layer order: earlier layers win, and
    // layered declarations beat unlayered declarations.
    if (aLayered !== bLayered) return aLayered ? 1 : -1;
    if (aLayered && bLayered && a.layerOrder !== b.layerOrder) {
      return b.layerOrder! - a.layerOrder!;
    }
  } else {
    // Normal declarations: later layers win, and unlayered declarations beat
    // every layered declaration.
    if (aLayered !== bLayered) return aLayered ? -1 : 1;
    if (aLayered && bLayered && a.layerOrder !== b.layerOrder) {
      return a.layerOrder! - b.layerOrder!;
    }
  }

  const specificity = compareSpecificity(a.specificity, b.specificity);
  if (specificity !== 0) return specificity;
  if (a.fileOrder !== b.fileOrder) return a.fileOrder - b.fileOrder;
  if (a.sourceOrder !== b.sourceOrder) return a.sourceOrder - b.sourceOrder;
  return a.ruleId - b.ruleId;
}

export interface CssCascadeEntry {
  winner: boolean;
  /** Highest-priority matching rule without @media/@supports/@container conditions. */
  unconditional_winner: boolean;
  conditional: boolean;
  value: string;
  important: boolean;
  selector: string;
  specificity: [number, number, number];
  layer: string | null;
  media: string | null;
  conditions: string[];
  file: string;
  line: number;
  rule_id: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function selectorMatches(selector: string, query: string): boolean {
  if (selector === query) return true;
  if (!query) return false;
  const decoded = csstree.ident.decode(selector);
  if (decoded !== selector && selectorMatches(decoded, query)) return true;
  // Treat the query as a selector token so '.winner' does not also match
  // '.winner-important'. Trailing pseudo-classes and combinators are allowed.
  // Class, ID, attribute, and pseudo queries carry their own left delimiter,
  // so they also match compound selectors such as '#id.card'.
  const hasOwnDelimiter = /^[.#:[]/.test(query);
  const prefix = hasOwnDelimiter ? "" : "(^|[\\s>+~,(])";
  const pattern = new RegExp(
    `${prefix}${escapeRegExp(query)}(?=$|[:\\s>+~.#[\\],()])`
  );
  return pattern.test(selector);
}

interface SelectorCompound {
  tokens: Set<string>;
  hasPseudoElement: boolean;
}

interface SelectorShape {
  compounds: SelectorCompound[];
  combinators: string[];
}

const PSEUDO_ARGUMENT_SELECTOR_CLASSES = new Set([
  "is",
  "where",
  "matches",
  "global",
  "local",
]);

function addPseudoArgumentTokens(
  node: PseudoClassSelector,
  tokens: Set<string>,
  hasPseudoElement: { value: boolean }
): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type !== "SelectorList") continue;
    for (const selector of child.children) {
      if (selector.type !== "Selector") continue;
      const nested = shapeFromSelector(selector);
      const subject = nested.compounds[nested.compounds.length - 1];
      if (!subject) continue;
      for (const token of subject.tokens) tokens.add(token);
      if (subject.hasPseudoElement) hasPseudoElement.value = true;
    }
  }
}

function collectCompoundTokens(
  nodes: readonly CssNode[],
  tokens: Set<string>,
  hasPseudoElement: { value: boolean }
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "IdSelector":
        tokens.add(`id:${csstree.ident.decode(node.name)}`);
        break;
      case "ClassSelector":
        tokens.add(`class:${csstree.ident.decode(node.name)}`);
        break;
      case "AttributeSelector":
        tokens.add(`attr:${csstree.generate(node).replace(/\s+/g, " ").trim()}`);
        break;
      case "TypeSelector": {
        const name = csstree.ident.decode(node.name).toLowerCase();
        if (name !== "*" && !name.endsWith("|*")) {
          tokens.add(`type:${name}`);
        }
        break;
      }
      case "PseudoElementSelector": {
        hasPseudoElement.value = true;
        const name = node.name.toLowerCase();
        tokens.add(`pseudo-element:${name}`);
        break;
      }
      case "PseudoClassSelector": {
        const name = node.name.toLowerCase();
        tokens.add(`pseudo:${name}`);
        // :not()/:has() describe conditions outside the subject token and must
        // not make the subject match classes mentioned in their arguments.
        if (PSEUDO_ARGUMENT_SELECTOR_CLASSES.has(name)) {
          addPseudoArgumentTokens(node, tokens, hasPseudoElement);
        }
        break;
      }
      default:
        break;
    }
  }
}

function shapeFromSelector(selector: Selector): SelectorShape {
  const compounds: SelectorCompound[] = [];
  const combinators: string[] = [];
  let current: CssNode[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const tokens = new Set<string>();
    const hasPseudoElement = { value: false };
    collectCompoundTokens(current, tokens, hasPseudoElement);
    compounds.push({ tokens, hasPseudoElement: hasPseudoElement.value });
    current = [];
  };

  for (const child of selector.children) {
    if (child.type === "Combinator") {
      flush();
      const combinator =
        child.name === " " ? " " : child.name.trim() || " ";
      combinators.push(combinator);
    } else {
      current.push(child);
    }
  }
  flush();
  return { compounds, combinators };
}

function parseSelectorShape(selector: string): SelectorShape | null {
  try {
    const node = csstree.parse(selector.trim(), { context: "selector" });
    if (node.type !== "Selector") return null;
    return shapeFromSelector(node);
  } catch {
    return null;
  }
}

function compoundMatches(rule: SelectorCompound, query: SelectorCompound): boolean {
  if (rule.hasPseudoElement && !query.hasPseudoElement) return false;
  for (const token of query.tokens) {
    if (!rule.tokens.has(token)) return false;
  }
  return true;
}

function combinatorMatches(rule: string, query: string): boolean {
  if (rule === query) return true;
  // A descendant query matches a direct child relation too.
  return query === " " && rule === ">";
}

function selectorShapeMatches(rule: SelectorShape, query: SelectorShape): boolean {
  const queryCount = query.compounds.length;
  const ruleCount = rule.compounds.length;
  if (queryCount === 0 || queryCount > ruleCount) return false;

  const offset = ruleCount - queryCount;
  for (let index = 0; index < queryCount; index++) {
    const ruleCompound = rule.compounds[offset + index]!;
    const queryCompound = query.compounds[index]!;
    if (!compoundMatches(ruleCompound, queryCompound)) return false;
  }
  for (let index = 0; index < query.combinators.length; index++) {
    const ruleCombinator = rule.combinators[offset + index];
    if (!ruleCombinator) return false;
    if (!combinatorMatches(ruleCombinator, query.combinators[index]!)) return false;
  }
  return true;
}

/**
 * Cascade only applies to the selector's subject (the rightmost compound).
 * Complex queries match a suffix of the rule selector, while pseudo-class
 * arguments such as :not()/:has() never make the subject match.
 */
function subjectMatches(selector: string, query: string): boolean {
  const rule = parseSelectorShape(selector);
  const parsedQuery = parseSelectorShape(query);
  if (rule && parsedQuery) return selectorShapeMatches(rule, parsedQuery);
  return selectorMatches(selector, query);
}

export function resolveCascade(
  analysis: CssAnalysis,
  selectorQuery: string,
  property?: string,
  file?: string
): Record<string, CssCascadeEntry[]> {
  const byProperty = new Map<
    string,
    Array<{ entry: CssCascadeEntry; candidate: CascadeCandidate }>
  >();
  const requestedProperty = property ? normalizePropertyName(property) : undefined;

  for (const rule of analysis.rules) {
    if (!matchesCssFile(rule.file, file)) continue;
    if (!subjectMatches(rule.selector, selectorQuery)) continue;
    for (const declaration of rule.declarations) {
      const declarationProperty = normalizePropertyName(declaration.property);
      if (requestedProperty && declarationProperty !== requestedProperty) continue;
      const conditional = rule.conditions.length > 0;
      const entry: CssCascadeEntry = {
        winner: false,
        unconditional_winner: false,
        conditional,
        value: declaration.value,
        important: declaration.important,
        selector: rule.selector,
        specificity: [
          rule.specificity.id,
          rule.specificity.class,
          rule.specificity.type,
        ],
        layer: rule.layer,
        media: rule.mediaQuery,
        conditions: rule.conditions,
        file: rule.file,
        line: declaration.line,
        rule_id: rule.id,
      };
      const candidate: CascadeCandidate = {
        important: declaration.important,
        layerOrder: rule.layerOrder,
        specificity: rule.specificity,
        fileOrder: rule.fileOrder,
        sourceOrder: rule.sourceOrder,
        ruleId: rule.id,
      };
      const list = byProperty.get(declarationProperty) ?? [];
      list.push({ entry, candidate });
      byProperty.set(declarationProperty, list);
    }
  }

  const result: Record<string, CssCascadeEntry[]> = {};
  for (const propertyName of [...byProperty.keys()].sort()) {
    const list = byProperty.get(propertyName)!;
    list.sort((a, b) => compareCascade(a.candidate, b.candidate));
    const winner = list[list.length - 1]?.entry;
    if (winner) winner.winner = true;
    // Conditional rules (@media/@supports/@container) can hide the default
    // winner, so surface the best unconditional rule separately.
    for (let index = list.length - 1; index >= 0; index--) {
      const entry = list[index]!.entry;
      if (!entry.conditional) {
        entry.unconditional_winner = true;
        break;
      }
    }
    result[propertyName] = list.map((item) => item.entry);
  }
  return result;
}

export interface CssVariableImpact {
  name: string;
  rule_id: number;
  file: string;
  line: number;
  selector: string;
  value: string;
  has_fallback: boolean;
  in_var_definition: string | null;
}

export interface CssClassImpact {
  id: number;
  file: string;
  line: number;
  selector: string;
  specificity: [number, number, number];
  layer: string | null;
  media: string | null;
  is_module: boolean;
}

export interface CssComponentImpact {
  ts_file: string;
  line: number;
  component_name: string;
  target_css_file: string | null;
  resolution_kind: string;
}

export interface CssImpactResult {
  symbol: string;
  kind: "custom-property" | "class" | "id" | "unknown";
  definitions?: CssVariableImpact[];
  consumers?: CssVariableImpact[];
  rules?: CssClassImpact[];
  components?: CssComponentImpact[];
}

function toVariableImpact(
  analysis: CssAnalysis,
  name: string,
  definitions: boolean,
  file?: string
): CssVariableImpact[] {
  return analysis.variables
    .filter(
      (variable) =>
        variable.name === name &&
        variable.isDefinition === definitions &&
        matchesCssFile(variable.file, file)
    )
    .map((variable) => ({
      name: variable.name,
      rule_id: variable.ruleId,
      file: variable.file,
      line: variable.line,
      selector: variable.selector,
      value: variable.value,
      has_fallback: variable.hasFallback,
      in_var_definition: variable.inVarDefinition,
    }));
}

function normalizeClass(name: string): string {
  return name.startsWith(".") ? name.slice(1) : name;
}

export function resolveCssImpact(
  analysis: CssAnalysis,
  symbol: string,
  file?: string
): CssImpactResult {
  if (symbol.startsWith("--")) {
    return {
      symbol,
      kind: "custom-property",
      definitions: toVariableImpact(analysis, symbol, true, file),
      consumers: toVariableImpact(analysis, symbol, false, file),
    };
  }

  if (symbol.startsWith("#")) {
    return {
      symbol,
      kind: "id",
      rules: analysis.rules
        .filter((rule) => matchesCssFile(rule.file, file) && selectorMatches(rule.selector, symbol))
        .map((rule) => ({
          id: rule.id,
          file: rule.file,
          line: rule.line,
          selector: rule.selector,
          specificity: [
            rule.specificity.id,
            rule.specificity.class,
            rule.specificity.type,
          ],
          layer: rule.layer,
          media: rule.mediaQuery,
          is_module: rule.isModule,
        })),
    };
  }

  const className = normalizeClass(symbol);
  const rules = analysis.rules
    .filter(
      (rule) =>
        matchesCssFile(rule.file, file) &&
        rule.classes.some((binding) => classNamesMatch(binding.name, className))
    )
    .map((rule) => ({
      id: rule.id,
      file: rule.file,
      line: rule.line,
      selector: rule.selector,
      specificity: [
        rule.specificity.id,
        rule.specificity.class,
        rule.specificity.type,
      ] as [number, number, number],
      layer: rule.layer,
      media: rule.mediaQuery,
      is_module: rule.isModule,
    }));

  // Global bindings have no target file; they apply to a plain stylesheet (or
  // :global rule) when the file filter matches a rule defining this class.
  const hasGlobalRuleMatch = analysis.rules.some(
    (rule) =>
      matchesCssFile(rule.file, file, analysis.root) &&
      rule.classes.some(
        (binding) =>
          classNamesMatch(binding.name, className) &&
          (!rule.isModule || binding.isGlobal)
      )
  );
  const components = analysis.bindings
    .filter((binding) => {
      if (binding.resolutionKind === "dynamic-unresolved") return false;
      if (!classNamesMatch(binding.className, className)) return false;
      if (binding.targetCssFile === null) {
        return !file || hasGlobalRuleMatch;
      }
      return matchesCssFile(binding.targetCssFile, file, analysis.root);
    })
    .map((binding) => ({
      ts_file: binding.tsFile,
      line: binding.line,
      component_name: binding.componentName,
      target_css_file: binding.targetCssFile,
      resolution_kind: binding.resolutionKind,
    }));

  return {
    symbol,
    kind: rules.length > 0 || components.length > 0 ? "class" : "unknown",
    rules,
    components,
  };
}
