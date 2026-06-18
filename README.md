# `loopscale` — deploy CLI for LoopScaleCloud

The `loopscale` CLI is the deploy companion to the [LoopZero OSS framework](https://github.com/getloopscale/loopzero). It authenticates with LoopScaleCloud, uploads your application bundle + `.loopscale/services.json` artifact, streams the build/deploy events, and surfaces logs and rollback controls.

## Install

```bash
# In your project (recommended — version-pinned in package.json):
npm install --save-dev loopscale

# Or globally:
npm install -g loopscale
```

You also need LoopZero installed so `loopscale deploy` can build the `.loopscale/services.json` artifact automatically. In typical LoopZero projects it is already a dev dependency:

```bash
npm install loopzero
```

## Quickstart (Plan v1.1 zero-config)

```bash
loopscale login                    # authenticate once per machine
loopscale                          # zero-config deploy — builds + uploads in one step
```

`loopscale` without a positional subcommand routes to `loopscale deploy`. When `.loopscale/services.json` is missing the CLI invokes `loopzero build --target loop-console` automatically as a subprocess (see `runLoopZeroBuild` source for the exact spawn defaults).

The legacy two-step sequence still works unchanged:

```bash
loopzero build --target loop-console   # explicit build
loopscale deploy --prebuilt              # upload only — skip auto-build
```

## CI/CD with prebuilt artifacts

CI pipelines that split build and deploy across stages (Vercel-style) use the `--prebuilt` or `--skip-build` flag:

```yaml
jobs:
  build:
    steps:
      - run: npm ci
      - run: npx loopzero build --target loop-console
      - uses: actions/upload-artifact@v4
        with:
          path: .loopscale/services.json
  deploy:
    needs: build
    steps:
      - run: npm ci
      - uses: actions/download-artifact@v4
      - run: npx loopscale deploy --prebuilt
        env:
          LOOPSCALE_TOKEN: ${{ secrets.LOOPSCALE_TOKEN }}
```

`--prebuilt` is an alias of `--skip-build` (Vercel parity). Both forms are accepted; choose whichever your team's CI templates use.

## Tuning subprocess defaults

Three environment variables tune the `loopzero build` subprocess that `loopscale deploy` runs:

| Variable | Default | Purpose |
|----------|---------|---------|
| `LOOPZERO_BUILD_TIMEOUT_MS` | `600000` (10 min) | Maximum build duration. Long-running monorepo builds often need to extend this. |
| `LOOPZERO_BIN` | (auto-resolved) | Absolute path to the `loopzero` binary. Useful when `node_modules/.bin/loopzero` cannot be auto-located (Docker volumes, non-standard installs). |
| `LOOPZERO_NON_INTERACTIVE` | `1` (forced) | Always `1` in the subprocess — prevents transitive npm tools from blocking on prompts. Set by the CLI; do not override. |

## Custom `distDir`

When `loopscale.config.ts` declares a non-default `distDir`, the auto-discovery for `.loopscale/services.json` will not find the artifact. Use `--services-json <path>` to point at the explicit emit location:

```bash
# loopscale.config.ts → distDir: 'out'
loopscale deploy --services-json ./out/services.json
```

## Rebuilding after `loopscale.config.ts` edits

The auto-build trigger only runs when `.loopscale/services.json` is absent. If you edit `loopscale.config.ts` and want the new shape on LoopScaleCloud, delete the cached artifact first:

```bash
rm -rf .loopscale && loopscale deploy
# OR
loopzero build --target loop-console && loopscale deploy --prebuilt
```

This matches Vercel's "trust the artifact" semantics — staleness detection across `package.json`, source files, and service definitions is intentionally not in scope (per Plan v1.1 ADR D2).

## All commands

```
loopscale                       # zero-config deploy (Plan v1.1 T4.1)
loopscale deploy [opts]         # build + upload + stream events
loopscale login                 # OAuth flow
loopscale logout                # clear local credentials
loopscale whoami                # current identity + tenant
loopscale logs [opts]           # tail or fetch build/runtime logs
loopscale rollback [opts]       # restore a previous release
loopscale promote [opts]        # staging → production
loopscale status [opts]         # show current release state
# ... and more — `loopscale --help` for the full list
```

## Breaking change disclosure (Plan v1.1 — intentional)

`loopscale` without a positional subcommand previously emitted `Unknown command: undefined. Run: loopscale --help` and exited 1. From v1.1 onward it delegates to `loopscale deploy` per Vercel-parity zero-config. Scripts that relied on the previous behavior for usage discovery should migrate to `loopscale --help`.

To detect the version boundary in a shell script:

```bash
loopscale --version | awk -F. '{ if ($1 == 0 && $2 < 2) print "old"; else print "new"; }'
```

## Source

This package is developed at [getloopscale/loop-cli](https://github.com/getloopscale/loop-cli). See [`CLAUDE.md`](./CLAUDE.md) for the architecture and the integration flow with the [LoopZero framework](https://github.com/getloopscale/loopzero).
