# Changelog

All notable changes to `loopscale` are documented here.
Format: Keep a Changelog + Semantic Versioning.

## [Unreleased]

### Added
- Extracted from the `loopscale` monorepo (`loopscale/cli/`) into this standalone repository
  via `git filter-repo` (history preserved) — M2 of the decomposition roadmap.
- Consumer-driven contract test (`tests/contract/engine-contract.test.ts`): asserts
  every `/api/v1` path the CLI calls exists in the vendored engine OpenAPI snapshot.
- Own CI (`.github/workflows/ci.yml`) + npm publish on tag (`publish.yml`).

### Changed
- Renamed the npm package from `@loopscale/cli` to `loopscale` (the `@loopscale` scope is
  unavailable on the public registry; `loopscale` matches the `getloopscale` org).
- Expanded `CLAUDE.md` into a self-governing repo contract (build/test, the cli↔engine
  seam, exit-code + `--json` invariants, and the dependency-direction invariant — upheld
  by HTTP-only design + the vendored OpenAPI contract test; a TS import-boundary check is
  a noted follow-up) — M5 of the decomposition roadmap.
