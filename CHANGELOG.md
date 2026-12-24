# Changelog

## Unreleased

## 0.3.1 — 2026-12-24

### Changed

- README trimmed from ~790 to ~225 lines: deep reference (hashing, storage internals, CSS and
  diff mechanics, full tool/response parameters) now lives in `docs/ARCHITECTURE.md`, the
  bundled agent skill, and `tsray help`; the README keeps install, quick start, CLI/MCP setup,
  configuration, and limitations.
- Internal refactor: `indexProject` diagnostics collection and symbol registration extracted
  into `project-diagnostics.ts` and `project-symbols.ts` (behavior-preserving; identical
  graph digests before/after).

### Fixed

- CLI no longer prints Node's `ExperimentalWarning` for `node:sqlite`. Commands that do
  not need SQLite (`version`, `help`, integration commands) no longer load it, and
  SQLite-backed commands filter only that experimental warning.
- Project cache input hashes now include a fingerprint of the installed TypeScript
  environment (lib files and package metadata). Reinstalling dependencies — for example
  switching between npm and pnpm layouts at identical versions — previously served stale
  cached diagnostics from a broken install indefinitely, because sources, compiler options,
  and resolved versions were unchanged.
- Worker entry files (`worker.ts`, `*.worker.ts`) are treated as entrypoints for dead-code
  analysis, so symbols used only from a `worker_threads`/web-worker entry are no longer
  falsely reported dead.
- Bare property accesses (getters and other non-call reads) now emit `references` edges, so
  `get_references` resolves getter usages and dead-code analysis no longer flags live
  getters as unused.
- Property-access reference edges only target indexed members or values; reads of
  unindexed fields no longer pollute the containing class/interface's reference list.
- CSS analysis treats Tailwind v4 default-theme custom properties (`--color-*` palette,
  `--font-sans`, text sizes, radius/shadow scales, …) as defined when a stylesheet imports
  `tailwindcss`, instead of reporting them undefined. Also removed unused exports from the
  bundled report web app found by dead-code dogfooding.
- Unified the project-cache version behind a single `PROJECT_CACHE_VERSION` constant
  (stored entries, readers, and the input-hash domain all use it); the hash domain and the
  stored format previously carried different numbers.
- Removed unreferenced internal exports found by tsray's own dead-code audit
  (`mergeProject`, `getTestReachable`, `getCycleMembers`, `CachedSummary`,
  `SOURCE_FILE_RE`, `TsReactIndexer.getLastHealthySnapshot`, and
  `CssAnalysisService.clear`).

## 0.3.0 — 2026-12-13

### Added

- Semantic graph and symbol indexing improvements: reaching any symbol in a module keeps its
  file node reachable for dead-code analysis, interface/base-class members, constructors, and
  React class lifecycle methods stay alive, React `use`/`useContext`/`createElement` edges are
  verified against the real React origin, and class constructors, arrow-function properties,
  accessors, overload signatures, destructured exports, and factory-created components are
  indexed.
- Scoped `run_tests`, `run_lint`, and `run_typecheck` runners with validated `files` and
  `package` options and package-manager-aware commands.
- Sibling test tsconfig discovery (`tsconfig.test.json` and friends) in single-project mode,
  configurable via `tsray.json` `includeTestConfigs`, plus explicit extra projects via
  `tsray.json` `projects`.
- CSS file scoping for `css_impact` and `css_cascade`, and `wait_until`, `wait_for_selector`,
  and `timeout_ms` options for `css_runtime_check`.

### Changed

- Release workflow now stages npm packages for maintainer 2FA approval instead of publishing
  directly from CI with a bypass token, uses Node.js 24 for staged-publishing support, and
  supports manual dispatch for an existing tag.
- MCP JSON budgets truncate cleanly under dotted/bracketed keys, payloads use consistent
  snake_case fields, diagnostics keep full file/line/code prefixes, and generated files are
  excluded from production LOC.
- Watch rebuilds coalesce concurrent edits and reload project configuration when files change.

### Fixed

- Parallel worker script path resolution and workspace dependency fingerprinting (including
  Yarn Classic lockfiles and unindexed `link:`/`workspace:` dependencies).
- Watch-mode path ignoring for repositories nested under `build`/`dist`-named ancestors, and
  MCP stdio servers now shut down cleanly when the client disconnects.
- `tsray diff --fail-on` rejects unknown gate names with exit code 2 instead of silently
  ignoring typos and passing.
- CSS diagnostics: `MISSING_CSS_MODULE_CLASS` is reported for modules defining zero local
  classes, and inert-declaration checks recognize multi-column layout and replaced inline
  elements.
- Antigravity MCP installation no longer appends `${workspaceFolder}` to the server arguments;
  Antigravity does not expand the variable, so the server received it as a literal path.
  Project-scope Antigravity installs now pin the entry's `cwd` to the project root instead,
  since Antigravity spawns stdio servers at `/`.
- Security dependency updates: `cross-spawn` 7.1.2 and `minimatch` 11.0.12 (npm audit clean),
  web dependencies (vite 8.4.1), and `actions/setup-node` 7.2.0.

## 0.2.1 — 2026-11-26

### Changed

- Publish the npm package as `@yanulabs/tsray` under the Yanulabs npm organization. The CLI
  binary remains `tsray`.

## 0.2.0 — 2026-11-26

### Added

- Optional CSS/CSS Modules analysis with `css_diagnostics`, `css_impact`, `css_cascade`, and
  `css_runtime_check` MCP tools. Uses `css-tree` plus `lightningcss`, resolves `baseUrl`/`paths`
  aliases, follows the TypeScript import graph for stylesheet order, and detects missing/unused
  module classes, undefined or cyclic custom properties, inert declarations, duplicates, and
  missing dependency imports. Playwright remains an optional peer dependency.
- CSS hardening: partial Tailwind analysis, generated CSS opt-in (`include_generated`), global
  dead-class audit (`audit_global_classes`), TypeChecker-resolved template classes, local
  `className` variables, helper transforms, `classList`/`setAttribute` usage, escaped class
  identifiers, and subject-aware cascade matching.

### Changed

- Split every oversized orchestration file into domain modules with stable facades:
  `tools/domains`, `index/queries`, `index/indexer`, `cache/store`, `render/exporters`,
  `cli/commands`, `cli/diff`, and `css/analysis` + `css/tsx`. Entry files such as
  `tools.ts`, `queries.ts`, `store.ts`, `exporters.ts`, and `diff.ts` are now composition or
  re-export facades; registration, parsing, projections, SQL schemas, and shared helpers are
  reusable modules.
- `version`, `--version`, and `-v` now print conventional Unix-style output
  (`tsray <version>`) instead of only the raw version number.

## 0.1.0 — 2026-11-26

Initial release.

### Added

- TypeScript Compiler API indexer with incremental `ScriptVersion` snapshots.
- React-aware edges: renders, wrapper HOCs, hooks, context providers/consumers, structural
  interface implementations, barrel re-exports, and checked references.
- Canonical, line-independent symbol IDs and SCC-safe semantic hashes.
- Dual SQLite cache (`node:sqlite`) for checkout-local working state and content-addressed
  shared summaries.
- chokidar watcher with 200 ms debounce, selective invalidation, and healthy-snapshot
  fallback.
- MCP stdio server with architecture, dependency, symbol, React, impact, dead-code, hotspot,
  and summary tools, plus test/typecheck/lint runners.
- Local report API with port fallback and `--port-file`.
- Markdown, Graphviz DOT, Mermaid, JSON, and single-file HTML exports.
- Detached-git-worktree architectural diff with CI gates.
- `db` commands for cache inspection, removal, and pruning.
- React 19 + Tailwind 4 report UI with graph, hotspots, modules, contracts, explorer,
  inspector, command palette, and live refresh.
- Goray-style ELK layered/orthogonal dependency graph with module colors, edge highlighting,
  DFS back edges, transitive reduction, hub/isolated filters, and fit-to-view controls.
- Multi-client MCP install/uninstall/status commands for OpenCode, Claude Code, Codex,
  Cursor, Gemini CLI, Antigravity, and Agents, with atomic JSON/TOML editing.
- Skill install/uninstall/status commands and Makefile/npm integration targets.
- Community health files: code of conduct, support guide, security policy, issue templates, and
  pull request template.
- npm package metadata, changelog/security files, and complete bundled-dependency license texts.
- Standalone HTML reports embed the project and bundled-dependency licenses plus the elkjs
  source-availability statement.
- Automated dependency updates and dependency audits in CI.
- Cross-platform package-build checks for macOS and Windows.
- Visibility-aware npm release workflow with provenance for public repositories and a packaged
  agent skill.

### Changed

- CI tests the minimum supported Node.js version, verifies generated report HTML and embedded
  content, pins third-party actions by commit, and applies workflow timeouts and concurrency
  limits.
- Releases validate the Git tag against `package.json`, require the tagged commit to be on
  `main`, and rebuild and verify report artifacts.
- npm packing builds the CLI automatically, verifies the published manifest, and ships
  self-contained source maps.

### Security

- Local report HTTP requests validate `Host` and `Origin`, reject unsupported methods, and
  return generic server errors without leaking stack traces.

### Fixed

- Resolve TypeScript project references that point directly to config files as well as directories,
  so standard solution-style Vite projects are indexed instead of appearing empty.
