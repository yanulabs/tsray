# tsray

Semantic TypeScript/React indexer, MCP stdio server, and offline architecture reporter.

`tsray` builds a line-independent semantic graph of symbols and React edges with
`ts.LanguageService` + `ts.TypeChecker`, caches it in SQLite, and serves it over MCP,
Markdown, DOT, Mermaid, JSON, and a single-file HTML report. It is the TypeScript
counterpart of [goray](https://github.com/yanulabs/goray) (for Go).

Unlike syntax-only tools (SWC, Babel, Biome, Tree-sitter), it never guesses: calls,
renders, context use, references, and interface implementations are resolved through the
compiler — including through barrel files and path aliases — so a component imported via
`src/components/index.ts` still edges directly to its declaration in `Button.tsx`.

## Requirements

- Node.js **>= 22.13** (built-in `node:sqlite`; no native addon). The CLI filters Node's
  `ExperimentalWarning` for `node:sqlite`.
- A project with `tsconfig.json` (project references and npm/pnpm workspaces supported).

## Install

From source:

```sh
git clone https://github.com/yanulabs/tsray.git
cd tsray
npm install
npm run build
npm link          # optional: exposes `tsray` on PATH
tsray version
```

Once a release is published to npm: `npm install --global @yanulabs/tsray`.

The report UI is prebuilt and embedded (gzip+base64), so `npm run build` needs no web
toolchain. Rebuild it with `npm run build:web` — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start

```sh
tsray index /path/to/react-app                              # build index once, sync DB
tsray serve /path/to/react-app                              # MCP stdio server + live report UI
tsray export html /path/to/react-app -o report.html --open  # offline single-file report
tsray export md /path/to/react-app -o ARCHITECTURE.md       # or: dot | mermaid | json
tsray diff main /path/to/react-app --fail-on cycles,breaking_api,untested_hotspots
```

`[path]` defaults to `.`, resolved upward to the nearest `tsconfig.json` (a file path inside
the project works too). Use `--workspace` for the workspace root or `--tsconfig <path>` for a
specific project. Workspace discovery includes only packages declared by
`pnpm-workspace.yaml`/`package.json#workspaces` by default; pass `--all-configs` (or set
`TSRAY_WORKSPACE_SCOPE=off` or `"workspaceScope": false`) to discover every tsconfig.

## CLI

```text
serve [path]                 MCP stdio server + live report UI
index [path]                 Build/sync the index once (no server/watcher)
export <html|md|dot|mermaid|json> [path]
diff [base-ref] [path]       Working tree vs a git ref (default HEAD); CI gates via --fail-on
db <path|info|rm|prune>      Inspect/maintain the local SQLite databases
install-mcp / uninstall-mcp / mcp-status [targets]
install-skill / uninstall-skill / skill-status [targets]
version | help
```

Run `tsray help` for every flag. Highlights:

- **`serve`** — report UI on `127.0.0.1:4321` by default (`--port`, `--port-range`,
  `--strict-port`, `--host`, `--port-file`, `--open`, `--no-watch`, `--log-level`); HTTP API:
  `/api/report`, `/api/symbol`, `/api/health`. `stdout` is MCP-only; logs and
  `TSRAY_REPORT_URL=` go to stderr. The report API has no auth — keep it on loopback.
  Live mode polls the UI every 5s.
- **`index`** — production TypeScript errors exit `1` without overwriting the last healthy
  snapshot (test/story errors are warnings); workspace indexes are resilient by default.
  `--allow-errors` / `TSRAY_ALLOW_ERRORS=true` opts a single project in. `--json` for
  machine-readable output.
- **`export`** — `html` (self-contained), `md`, `dot`, `mermaid`, `json`. Graph flags:
  `--scope module|file|symbol`, `--root <id>` (required for symbol scope), `--depth <n>`.
- **`diff`** — reports new/resolved cycles, breaking or added exports, new/resolved dead
  code, and untested hotspots (complexity >= 10). Gates exit `1`; a missing repo/ref exits
  `2`. Base-ref worktrees are temporary and always removed; only diff trusted repos
  (submodules are checked out).
- **`db`** — `path` prints the DB location without creating it, `info` shows counts/metadata,
  `rm` deletes working (or `--summaries`/`--all`) DBs, `prune` removes DBs of deleted
  worktrees.

## MCP setup

```sh
tsray install-mcp opencode,cursor       # register with MCP clients (no target = interactive picker in a terminal)
tsray install-mcp --scope project --target opencode
tsray install-skill opencode            # bundled agent skill (tool routing, summary workflow)
tsray mcp-status
```

Supported targets: OpenCode, Claude Code, Codex, Cursor, Gemini CLI, Antigravity, and the
shared Agents directory. Installer config paths and JSONC/atomic-write handling:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#mcp-client-integration). Env overrides
(`TSRAY_MCP_*`, `TSRAY_SKILL_*`) and all flags: `tsray help`. For OpenCode JSONC use its
own command:
`opencode mcp add tsray --global -- node /path/to/tsray/dist/cli/index.js serve`.

Manual/generic MCP config:

```json
{
  "mcpServers": {
    "tsray": {
      "command": "node",
      "args": ["/absolute/path/to/tsray/dist/cli/index.js", "serve", "/path/to/repo"]
    }
  }
}
```

The server resolves the active workspace automatically; append a repo path to `serve` to pin one.

## MCP tools

Grouped (full catalog with parameters: [.opencode/skills/tsray/SKILL.md](.opencode/skills/tsray/SKILL.md)):

- **Project & architecture** — `project_info`, `get_codebase_map`, `get_module_overview`,
  `get_dependency_graph`, `explain_dependency`
- **Symbols** — `lookup_symbol`, `get_api_surface`, `get_references`, `get_call_graph`,
  `get_function_body`
- **React & contracts** — `get_component_tree`, `find_implementations`
- **Risk & audit** — `get_impact_analysis`, `get_dead_code`, `get_hotspots`
- **Summaries** — `list_stale_summaries`, `get_summary_context`, `upsert_summaries`,
  `get_summary_coverage`
- **Commands** — `run_tests`, `run_typecheck`, `run_lint` (execute project scripts — trusted
  repos only)
- **CSS** — `css_diagnostics`, `css_impact`, `css_cascade`, `css_runtime_check` (on-demand;
  standard CSS/CSS Modules; the runtime check needs the optional Playwright peer dependency)
- **Maintenance** — `reindex`

Responses are compact and paginated by default (`compact`, `limit`/`offset`/`next_offset`,
`max_chars`); source is opt-in. JSON fields are snake_case.

React edges include `renders`, `wraps` (`memo`/`forwardRef`/`lazy`), `uses_hook`,
`provides_context`/`consumes_context`, plus checked `calls`, `references`, `imports`,
`re_exports`, and `implements` (nominal + structural via `isTypeAssignableTo`).

Canonical, line-independent IDs — `sym:src/components/Button.tsx#Button`,
`sym:src/components/Button.tsx:ButtonWidget#render`, `file:src/components/Button.tsx` —
so summaries survive line shifts and branch switches.

## Configuration

Optional `tsray.json` (or `tsray.config.json`) at the project root. Dead code is reachability
from entrypoints (app entries, Next.js/Remix routes, pages, tests, stories, configs, scripts,
workers, and package exports by default); add your own:

```json
{
  "projectId": "acme-web",
  "entrypoints": ["src/features/**/register.ts"],
  "exclude": ["**/legacy/**"],
  "workspaceScope": false,
  "runner": {
    "test": "npm run test -- --run",
    "typecheck": "npm run typecheck",
    "lint": "npm run lint"
  }
}
```

`runner.*` overrides auto-detection (package scripts, then vitest/jest, `tsc --noEmit`,
eslint/biome).

| Variable | Purpose |
| --- | --- |
| `TSRAY_DB` | Single-database override (`:memory:` supported) |
| `TSRAY_CACHE_DIR` | Cache root override |
| `TSRAY_PROMPT_VERSION` | Summary prompt version (default `v1`) |
| `TSRAY_PORT` / `TSRAY_PORT_RANGE` / `TSRAY_HOST` / `TSRAY_STRICT_PORT` / `TSRAY_PORT_FILE` | `serve` bind settings |
| `TSRAY_ALLOW_ERRORS` | Update despite production type errors |
| `TSRAY_WORKSPACE_SCOPE` | `off`/`false` disables workspace package scoping (`on`/`true` forces it; default scoped) |
| `TSRAY_WORKERS` | Worker count for full multi-project indexes |
| `TSRAY_LOG_LEVEL` | `off` \| `error` \| `info` |
| `TSRAY_DEBUG` | Stack traces from CLI failures |

## Storage, summaries, and the report UI

Two SQLite databases live outside the repo (cache root: `~/Library/Caches/tsray` on macOS,
`%LOCALAPPDATA%\tsray` on Windows, `$XDG_CACHE_HOME/tsray` or `~/.cache/tsray` elsewhere;
override with `TSRAY_CACHE_DIR`):

- **Working DB** (per checkout) — symbols, edges, files. Safe to delete; `tsray index` rebuilds it.
- **Summary DB** (shared, content-addressed) — validated summaries across worktrees/branches.

Clients generate summaries; `tsray` only validates and caches them (it never calls an LLM).
Hashing, staleness (`synced`/`soft_stale`/`hard_stale`/`missing`/`not_eligible`), and schemas:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the bundled skill.

The report (offline `file://` or live via `serve`) has an ELK module graph, hotspots, module
cards, an interface-contract matrix, a symbol explorer/inspector, and `Cmd+K`/`Ctrl+K` search.

## Development

```sh
npm run lint && npm run typecheck && npm test && npm run build
npm run build:web    # rebuild report UI (requires web/node_modules)
npm run build:bin    # optional single binary via Bun (needs node:sqlite support)
```

The fixture in `test/fixtures/react-app` exercises barrels, aliases, hooks, contexts,
wrappers, entrypoints, and incremental rebuilds. See [CONTRIBUTING.md](CONTRIBUTING.md) for
design rules and release steps.

## Limitations

- Each workspace package is indexed as its own LanguageService program (own compiler options,
  aliases, React types). Referenced sibling projects resolve types but aren't indexed unless
  under the project root — use `--workspace` for the whole graph.
- Structural interface matches (`via: "structural"`) are broader than nominal `implements`.
- Sources are indexed, not bundled: runtime-only dynamic imports and non-literal specifiers
  aren't resolved.
- CSS: preprocessors are skipped; Tailwind/CSS-in-JS need compiled CSS or `css_runtime_check`.
  Cascade resolution assumes media/state conditions match.
- The indexer never executes analyzed code; the MCP command tools (`run_*`) do.

## Docs and license

- [Architecture guide](docs/ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) ·
  [Support](SUPPORT.md) · [Security policy](SECURITY.md) (report vulnerabilities privately) ·
  [Changelog](CHANGELOG.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
