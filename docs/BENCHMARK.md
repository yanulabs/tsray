# Benchmarks

`scripts/bench.mjs` compares a base git ref with the current working tree on a
generated synthetic monorepo, so no private repository is needed.

```sh
npm ci
npm run bench
npm run bench -- --base main --packages 40 --runs 5
```

Each run measures:

- `tsray version` startup,
- cold `tsray index` with a fresh `TSRAY_CACHE_DIR`,
- warm `tsray index` reusing that cache directory.

Base and working-tree runs alternate to reduce ordering bias, and results are
reported as median and minimum milliseconds for each build. The synthetic
monorepo contains N workspace packages (`--packages`, default 8) with project
references and cross-package imports.

The script fails if the builds return different file, module, symbol, or edge
counts, or if counts change between runs. A median cold or warm index regression
above `--threshold` (default 20%) prints a warning without failing. On pull
requests, the non-blocking CI `Benchmark` job runs this comparison against the
base branch and emits a GitHub warning annotation on regressions.

Run `npm run bench -- --help` for all options (`--base`, `--packages`,
`--runs`, `--threshold`, `--keep`). Both the base ref and the working tree are
built with `npm run build`; if the base lockfile differs from the working tree,
the script installs the base dependencies with `npm ci`.
