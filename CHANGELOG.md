# Changelog

All notable changes to the `loopscale` package are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `loopscale validate` and `loopscale deploy` accept an app of `type: run` with a `timeout` in seconds, from 1 to 86400: a program a workflow starts on request. A run takes no `port`, `healthcheck`, `replicas` or `autoscaling`, and only a run takes a `timeout`; the CLI refuses these with the platform's words. `loopscale deploy` sends a run's type and timeout with the build, and the platform builds it and stores its timeout with the release without starting it (#154, getloopscale/loop-runtime#1777).
- `loopscale deploy --json` carries the API's `reason_code` when the build fails, such as `ENVIRONMENT_RECOVERING` or `DELIVERY_OPERATION_CONFLICT` for a deploy the platform refused, so a script can branch on the code instead of the text (getloopscale/loop-runtime#1649).

### Fixed
- `loopscale deploy` sends one Idempotency-Key per deploy instead of one per minute, so a deploy whose answer was lost no longer starts a second build when it is sent again after the minute changed, and two deploys that differ only in `--no-cache` are no longer refused with `422 IDEMPOTENCY_MISMATCH`. The key is a random UUID bound to the whole request. It is kept in the CLI's config directory (`pending-builds.json`) until the API answers, and for 24 hours at most, so sending the same deploy again after a lost answer replays it and gets the build the first one started (#126).
- A refusal whose `Retry-After` asks for a wait longer than 30 seconds, such as 503 `CELL_CAPACITY_EXHAUSTED` with `Retry-After: 120`, is no longer sent again after 30 seconds, before the API is ready for it. The command stops with the API's message and says when to send it again ("Send the command again in 120 seconds.") (#140).
- `npm run descriptor:check` no longer fails with HTTP 403 when the unauthenticated GitHub API limit of the address is spent: without `GITHUB_TOKEN` it reads the pinned loop-runtime commit with git and sends no request to the API. With `GITHUB_TOKEN` it still uses the API, and a 403 or 429 for a spent rate limit is reported as a rate limit with its reset time, not as a drift (#151).
- `loopscale env list` reads every page of environments, 100 at a time, instead of only the API's first 50, and prints the API's count. `--json` reports `total` as the API's count of all environments, where it used to be the number of rows in the first page. If the API stops returning rows before reaching its count, the list ends with "Showing N of M environments" (#111).

## [0.9.0] - 2026-12-25

### Changed
- A 409 other than `DEPLOY_IN_PROGRESS` is shown with the API's code and message, in `--json` too, instead of "Another operation is in progress" and code `DEPLOY_IN_PROGRESS` (#144, getloopscale/loop-runtime#1441). `promote`, `rollback` and `scale` print a conflict of state, such as `INVALID_TRANSITION`, as the API wrote it; a 409 without a code is `CONFLICT`. `project create` takes only `PROJECT_EXISTS` as a project that already exists, and `cancel` only `BUILD_ALREADY_COMPLETED` as a build that ended.
- A lock timeout, which the API now answers as 503 `LOCK_TIMEOUT` with `Retry-After`, is sent again after the wait the API asks for. Once the repeats run out the command prints the API's message, which says which lock was busy, and exits 3 with code `LOCK_TIMEOUT`; when an earlier attempt may have completed, it says so (#144, getloopscale/loop-runtime#1441).
- `loopscale validate`, `loopscale deploy` and every command that reads `loopscale.yaml` or `loopzero.yaml` read it under the schema the platform reads a push from GitHub with (getloopscale/loop-runtime#1375), and refuse what the platform refuses, with the same words: an unknown field, with the field it probably meant (`apps.web.replica: unknown field, did you mean "replicas"?`), a value of the wrong type (`apps.web.port: expected integer, got string "8080"`) or past its limit, a worker with a port, and `replicas` beside `autoscaling`. Unknown fields were warnings before; they are errors now. `framework`, `build`, `dockerfile`, `render`, `env`, `commands`, `ignore`, `name`, `autoscaling.cooldown` and `type: frontend` are no longer read and are refused. A project may now have more than one server and more than one worker. `loopscale validate --json` names the field of each error in `errors[].field`. A descriptor that is not UTF-8 text, that holds U+0085, U+2028 or U+2029, or that uses the non-specific tag `!` is refused as unreadable, because the platform's YAML reader and the CLI's would read it differently. (#1375).
- A command refused because the account is suspended for an unpaid renewal (402 `ACCOUNT_SUSPENDED`) points to the billing page to update the payment method, instead of to change the plan (#138, getloopscale/loop-runtime#1388).

### Removed
- The "Progressive deploy" line of `loopscale status`, which read a `rollout` field the API never sends (#134).

### Fixed
- A command that times out stops its requests: the one in flight is aborted and no repeat or token refresh is sent, so a command no longer reports a timeout and then completes the change it gave up on. It prints one result, the timeout, where `--json` used to print a second document for the aborted request (#144, getloopscale/loop-runtime#1441).
- `loopscale deploy` reads the cause of a failed deploy from `reason_code` and shows the API's `reason` as written, so a probe failure keeps its path and status instead of printing lowercased (getloopscale/loop-runtime#1435). `--json` carries `reason_code`. A deploy the release reaper ends with `deploy.git_push_failed` or `deploy.failed` now ends the command with exit code 3, instead of waiting for the stream to close.
- `loopscale deploy` prints a canary abort without a percentage when the API did not observe the weight the canary reached, instead of "aborted at 0%"; `--json` carries `weight: null` then (getloopscale/loop-runtime#1436).
- `loopscale deploy` prints the build's error when it learns of the failure by polling, read from `error`, the field the API sends, instead of "unknown error" (#133).

## [0.8.0] - 2026-12-22

### Changed
- `loopscale deploy` uploads a tar.gz of the directory that holds `loopscale.yaml` as it is on disk, inside a git work tree with commits too: local changes and untracked files are included, and what the defaults, the repository's `.git/info/exclude`, the `.gitignore` files from the repository root down and the `.loopscaleignore` files from the project directory down exclude is not, each file's patterns read relative to its own directory and with the repository's `core.ignorecase`, as git reads them. Your global excludes (`core.excludesFile`) are not read, and the command says so. A `.git` entry, the directory or the file of a linked worktree or a submodule, is never uploaded, and neither is an environment file (`.env`, `.env.` and `.env.*`, a line break after the dot included) in any letter case, whatever a rule or `core.ignorecase` says. A project under a directory that an ignore file above it excludes uploads nothing, as git does not look inside it, and a rule in the project no longer takes a file back. When git fails for another reason than a missing repository, a `.git` points at a repository that is not there, or an ignore file exists and cannot be read, the deploy stops with the error (`SOURCE_ID_FAILED`, exit code 1) instead of uploading without those rules. A project in a directory whose name starts with two dots, such as `..app`, or ends in a space, is read as part of its repository. A branch with no commit yet has no commit; a HEAD that names a missing object stops the deploy with `SOURCE_ID_FAILED`. The archive no longer records modification times. The platform builds from a verified archive and refuses a git bundle with `SOURCE_ARCHIVE_REJECTED` (#125, getloopscale/loop-runtime#1072).
- `loopscale deploy` no longer says "Only committed code will be deployed". It says how many files it uploads from which directory, names the commit the tree came from and whether it has local changes, and after the upload prints the reference the platform keeps the source under (`ch-<digest>`), which the build uses (#125).
- `loopscale deploy` sends the commit the source came from and whether the uploaded files differ from it (`source_commit`, `source_tree_modified`) as provenance beside the archive. It is computed over the archive it uploads, against the tree of the commit it names, resolved once: a packed file the commit does not have, or has with other bytes or another mode (a committed symbolic link now a regular file with the same bytes included), marks the tree modified, whatever git's index says (`assume-unchanged`, `core.fileMode`) and whatever changes on disk after the pack, and what the rules left out when the files were selected does not, even if a rule changes before the comparison. Blobs are compared in the repository's object format, SHA-1 or SHA-256 (#125).

### Fixed
- `loopscale deploy` stops with `API_INCOMPATIBLE`, before any build starts, when the API answers the upload without the digest and size of the archive it stored: such an API predates source archives, caps uploads at 64 MiB and rebuilds them as a git commit, which can drop files a `.loopscaleignore` re-included. An answer that is not a JSON object, or whose `commit_sha` is not `ch-` and that digest, whose size is not a positive whole number or whose `apps` is not a list of names, is refused the same way. Update the platform first, or keep an older CLI until then (#125).
- `loopscale deploy` uploads exactly the files it selected, each a regular file: a file that vanishes, cannot be read or turns into a directory or a link while it is packed stops the deploy with `SOURCE_CHANGED` before the upload, with or without git, and a file with other hard links is packed with its own bytes instead of as a link the platform refuses. An archive that holds a file it did not select, or lacks one it did, stops the deploy the same way. (#125).
- `loopscale deploy` reads `loopscale.yaml` and `services.json` once: the build's apps come from those bytes, the upload sends them, and when the archive holds either file with other bytes the deploy stops with `SOURCE_CHANGED`. A manifest built from the descriptor is no longer written to a temporary file. A `services.json` that cannot be read fails with `SERVICES_JSON_UNREADABLE`, and one past 256 KiB with `SERVICES_JSON_TOO_LARGE`, before the upload. When it builds the manifest from the descriptor, a `.loopzero/services.json` that appears in the archive afterwards stops the deploy with `SOURCE_CHANGED`, and so does a descriptor the platform reads first (`loopscale.yaml` before `loopzero.yaml`) that appears in the archive when the deploy read the other one (#125).
- `loopscale deploy` applies the platform's limits to the archive before the upload (100000 files, 1 GiB in one file, 5 GiB in all) and exits with `BUNDLE_TOO_LARGE` past them; it no longer goes ahead when it cannot read the archive's size, and it reads the archive as a stream instead of holding each file in memory. Every directory a file sits in counts against the 100000 entries, as the platform counts it. (#125).
- The archive `loopscale deploy` uploads is written with mode `0600` in a private temporary directory and removed however the deploy ends, a failed pack included; a removal that fails for another reason than a missing file is reported. A removal that fails after the upload is a warning that names the file, and the deploy keeps its outcome. (#125).
- `loopscale deploy` run from a subdirectory uploads the project, from the directory of `loopscale.yaml`, instead of the subdirectory. Outside a git repository it now finds `loopscale.yaml` in a parent directory (#125).
- `loopscale deploy` packs a file whose path starts with `@`, such as an npm scope directory, instead of failing or reading it as another archive (#125).
- The warning about potentially sensitive files inspects the files the deploy uploads, untracked ones included, instead of the files git tracks, and matches their names in any letter case (#125).

## [0.7.0] - 2026-12-21

### Changed

- `loopscale env delete` waits for the deletion to finish when the API accepts it in the background (getloopscale/loop-runtime#1031), as `project delete` does: it checks the deletion every two seconds for up to 10 minutes and shows a step the server is retrying. `--json` keeps `name`, `project` and `status` and adds `deletion_id` (#120). A deletion still running when the wait ends exits with code 3 and prints its status URL; running the same command again resumes the wait. An API that still deletes in the request works as before.
- `loopscale project delete` waits for the deletion to finish on APIs that delete in the background (#119). The API accepts the request, and the CLI checks its progress every 2 seconds until the project or environment is gone. While a step keeps failing it prints the server's error and says the server is retrying it. After 10 minutes it stops waiting, exits 3 with code `DELETE_PENDING`, and prints the status URL and the command to run again; the deletion goes on without the CLI. A project that no longer exists now exits 0 with status `already_deleted` instead of failing. Older APIs that delete synchronously work as before. The `--json` result of a background deletion carries the deletion record (`id`, `state`, `step`, `attempts`, `last_error`) in place of `deleted_environments` and `cancelled_builds`. (getloopscale/loop-runtime#1011)

### Fixed

- `loopscale deploy` no longer exits 0 when the deploy stream ends before the deploy reports its outcome (#121). It follows the build's `deploy_status` until it is final and prints one result whose `status` and `exit_code` match the exit code: 0 once the deploy succeeded, 3 when it failed or is still running after the wait, 2 when the build failed. The API's `stream.timeout` event now ends the stream the same way, instead of waiting 30 minutes. Before, a successful build after a dropped stream exited 0 while `--json` printed `exit_code` 3 with no `status`.

## [0.6.2] - 2026-12-18

### Changed

- The CLI is now licensed under MIT instead of a proprietary license, like the LoopScale SDKs. You can use, modify and redistribute it under the MIT terms. (#115)

## [0.6.1] - 2026-12-18

### Fixed

- `loopscale scale` tells a queued scale and a saved one apart. When another change to the environment is in progress, it says the scale applies as soon as that change finishes and nothing else is needed. When nothing runs yet, it says the first deploy starts with the scale. Both used to say to edit `loopscale.yaml` and deploy. (getloopscale/loop-runtime#686)

## [0.6.0] - 2026-12-13

### Changed

- The CLI no longer falls back to `http://localhost:8080` when `LOOPSCALE_URL` is not set. A command that calls the API now stops before it starts and says how to set it, with an example; `init`, `validate`, `logout`, `doctor`, `--help` and `--version` work without it. If you relied on the old default, run `export LOOPSCALE_URL=http://localhost:8080`. (#92)

### Fixed

- Connection errors name the API URL the CLI tried, including `login`, `login --token`, `whoami`, `deploy`, `logs --follow`, `storage` and `doctor`, whose token check also says why it could not validate the token instead of assuming the network is down. `login --token` reported "Service temporarily unavailable" when it could not connect at all. (#92)
- `loopscale doctor` reports a `loopscale.yaml` that does not parse as a failed check with the parse error. It said the file was present and valid. (#104)

## [0.5.6] - 2026-12-13

### Fixed

- `loopscale auth refresh` now tells you to run `loopscale login` when no refresh token is stored or the refresh fails. It used to point at a script from the platform repository that customers do not have. (#99)
- Help text, deploy failure hints, `loopscale validate` and `loopscale doctor` no longer use internal plan names or cluster terms, and every command they suggest exists: `loopscale domain list`, `loopscale secret list` and `loopscale validate` replace `domains list`, `secrets list` and `deploy --dry-run`. (#99)
- `loopscale billing` and `loopscale billing portal` say that billing is not available for the account and point at the dashboard when the API has no billing for it, instead of claiming a self-hosted install. (#99)
- `loopscale deploy` names the `loopscale secret set` command when declared secrets are missing, in place of a documentation link that does not exist. (#93)

## [0.5.5] - 2026-12-13

### Fixed

- `loopscale logs --follow` and `loopscale logs --runtime` no longer drop log lines that arrive close together. The CLI compared the nanosecond line ids as JS numbers, which cannot tell apart ids less than about 256 ns apart, and it also dropped a second line that shared one nanosecond with the first. (#94)
- `loopscale deploy` now receives the build stream's `stream.timeout` and `JOURNAL_EXPIRED` events. The server sends them with the id `0`, which the CLI treated as an old event and dropped, so after a reconnect it never switched to polling the build status. (#95)

## [0.5.4] - 2026-12-12

### Fixed

- `loopscale validate` and `loopscale deploy` now check the `env`, `replicas` and `autoscaling` fields of an app that declares `runtime`, and warn about its unknown fields. They skipped those checks for such an app, so a descriptor with `replicas: 0` passed locally and was refused only by the API. (#84)

## [0.5.3] - 2026-12-10

### Fixed

- `loopscale deploy` now sends each app's `healthcheck` from `services.json`, `loopscale.yaml` or `loopzero.yaml` with the build. It never did, so the platform probed `/health` and an app that answers elsewhere never became ready. A path the platform would refuse (one that does not start with `/`, has a space or a character outside visible ASCII, or runs past 512 characters) now stops the deploy before the upload, and `loopscale validate` reports it. (#82)

## [0.5.2] - 2026-12-10

### Fixed

- `loopscale logs --runtime` now shows what the app logs. It never opened the stream, so it printed nothing and waited until it was killed. It also honours `--since` and `--project` now, which runtime mode ignored. (#78)

## [0.5.1] - 2026-12-07

### Security

- `tar` moves to 8.0.2 and `js-yaml` to 4.3.2. The CLI shipped `tar` 7.5.13, with one CRITICAL and 17 HIGH advisories, which builds the upload bundle in `deploy`, and `js-yaml` 4.1.1, with three HIGH ones, which reads `loopscale.yaml`. (#74)

## [0.5.0] - 2026-12-07

### Changed

- The CLI now needs Node 22.15 or later, up from Node 20, which reached its end of life in April 2026. The OpenTelemetry trace SDK it moved to requires it. (#67)

### Fixed

- Installing the CLI no longer warns that four OpenTelemetry packages are deprecated: tracing now uses `@opentelemetry/sdk-trace` 3.x and the OTLP exporter 0.302. (#67)
- `LOOPSCALE_TRACING_ENABLED=true` now traces the installed `loopscale` command. The command npm installs never started tracing, and runs that ended in help, a version or a usage error left before their spans were sent. (#69)

### Security

- The command span no longer records the command line. It sent every argument to the trace collector, a `login --token` value included; it now carries only the name of a known command. (#70)

## [0.4.0] - 2026-12-07

### Added

- `loopscale team create <name>` creates a team in your account through the console, which lets the owner or an admin of the account do it, up to the number of teams the plan allows. Over the limit it exits 3 with the console's refusal, which names the limit, the usage and where to upgrade. It calls the console root, so it works when `LOOPSCALE_URL` ends in `/engine`, and takes `--json`. (getloopscale/loop-console#487)

### Fixed

- A plan limit refusal that already names where to upgrade no longer repeats the address at the end of the message. (#62)

### Changed

- The LoopScale proprietary license replaces the Apache-2.0 license, and the package manifests declare it. Versions already published keep the license they shipped with. (#58)
## [0.3.0] - 2026-12-05

### Added
- `loopscale sandbox list` shows the organization's sandboxes that are running or paused, with state, image, whether outbound network is open or restricted, and creation time. `loopscale sandbox kill <id>` terminates one. Both take `--json`, and both call the console root, so they work when `LOOPSCALE_URL` ends in `/engine` (#49). A kill whose answer was lost and that the CLI sent again reports the sandbox terminated, where the second attempt found it already gone (#54).

### Fixed
- `loopscale deploy` exits 3 when the server reports that the deploy failed. It exited 0 whenever the build had succeeded, so a sync timeout printed "Deploy failed" and a CI script carried on as if the deploy were live.
- `loopscale deploy` reports how long the deploy took. It printed the last phase alone, so a three minute deploy read "Deploy completed in 9s". When the server sends no build duration, the total is now the time the command waited.
- `loopscale logs` prints the message of a build progress line under the step it belongs to, such as `[security-scan] Security scan completed in 1s`, where it printed the raw `::loop-runtime:: phase=... msg="..."` line.
- `loopscale project inspect` shows your email in "Created by" for a project you created. It showed the account ID.
- `loopscale login --device-flow` starts waiting for the authorization as soon as it prints the code. It used to wait for the browser opener to exit first, so on a machine where `xdg-open` does not return, authorizing in the browser had no effect and the login hung (#25).
- `loopscale storage stat`, `list`, `delete` and `share` exit 4 with a message about the storage scope when the API refuses the key (401 or 403), and exit 1 with "File not found." on a 404. They exited 5 with "Storage is temporarily unavailable", because the error from the API client keeps the HTTP status in another field (#52).
- A command that sends a POST without an `Idempotency-Key`, such as `loopscale rollback`, no longer sends it again after a timeout, a dropped connection or a 502/504, when the server may already have acted. A rollback repeated that way went back one release too many. A refusal with 429, or 503 with `Retry-After`, is still retried, and so is a request whose connection the server refused; the CLI now waits the time `Retry-After` asks for (#12).

## [0.2.0] - 2026-11-27

### Added
- `loopscale init` writes a `loopscale.yaml` for the project in the current directory. It detects a Node project from `package.json` and a Python project from `requirements.txt` or `pyproject.toml`, and takes `--project`, `--app`, `--runtime`, `--start`, `--port` and `--force`. Nineteen messages already told people to run it (#33).
- An app in `loopscale.yaml` may declare `runtime` (`node` or `python`) and `start`. The platform builds its image from the two, so the app needs no `framework` and no Dockerfile (#34).
- `loopscale deploy` reads the manifest the LoopZero framework writes in `.loopzero/services.json`.
- `loopscale rollback --no-wait` returns right after the API accepts the rollback (#26)
- `loopscale rollback` prints the id of the rollback and returns it as `rollback_id` in `--json`, on success and on failure. The id names the rollback's record, which the console lists under Deployments (getloopscale/loop-runtime#128)

### Changed
- The package is `loopscale`, with no scope: `npm install -g loopscale`, or `npx loopscale` with no install. `@getloopscale/cli` stops at 0.1.1. The command is still `loopscale`.
- The project descriptor is `loopscale.yaml`. The CLI reads `loopscale.yaml`, then `loopzero.yaml`, and uses the first one it finds in the nearest directory. Messages name `loopscale.yaml`, or the file that was read when one was found. `loopscale validate --json` reports that file name in `errors[].field` (getloopscale/loop-runtime#89)
- `loopscale deploy` no longer runs `loopzero build`. A project with no `services.json` has its manifest built from `loopscale.yaml`, as a push to a connected repository does. An app with no `runtime` is refused with the lines to add (#34).
- A command refused for a plan limit (HTTP 402) says where the plan is changed: `Plan limit reached: Starter allows 50 builds per month (current: 50). Upgrade your plan to continue. See https://app.getloopscale.com/billing to change your plan.` The address is the `upgrade_url` of the API, resolved against `LOOPSCALE_DASHBOARD_URL` when it is a path.

### Removed
- The CLI no longer reads any name from before the product was called LoopScale. Rename the files in a project that still has them:
  - `loopscale.yaml` is no longer a descriptor. Use `loopscale.yaml`.
  - `.loopscaleignore` is no longer read. Use `.loopscaleignore`.
  - `.loopscale/services.json` and `.loopzero/services.json` are no longer read. The LoopZero framework writes `.loopzero/services.json`.
  - `loopscale storage sync` keeps its state in `.loopscale/` and ignores a `.loopscale/` directory left by an earlier version, so the first sync after the upgrade compares every file again.
- `loopscale deploy --skip-build` and `--prebuilt`. They skipped the local build, which is gone.

### Fixed
- `loopscale deploy` accepts the descriptor a push deploys. An app with `runtime` and `start` was refused with "framework 'custom' requires a Dockerfile" (#34).
- `loopscale deploy --json` prints one outcome for a deploy whose service never becomes healthy. It printed a `CANARY_ABORTED` document and then a `DEPLOY_FAILED` one, because the two events the API sends for that failure were handled at the same time (#29)
- `loopscale rollback` waits for the rollback to end. The API answers the request with 202 and finishes in the background, and the command printed "Rollback completed" and exited 0 on that answer. It now follows the project status and exits 0 only when the target release is active; it exits 3 with `ROLLBACK_FAILED` when the previous release stays active, `ROLLBACK_SUPERSEDED` when another release took over, and `ROLLBACK_NOT_CONFIRMED` after 16 minutes without an answer. With `--json` the final line carries that state (#26)

## [0.1.1] - 2026-11-23

### Changed
- Releases are published from GitHub Actions through npm trusted publishing, so each version carries a signed provenance statement linking it to the commit and workflow that built it (#22)

## [0.1.0] - 2026-11-23

### Added
- The `loopscale` command, installed with `npm install -g @getloopscale/cli` (#20)
- `loopscale login`, `logout` and `whoami` sign in through the browser (device flow) and keep the login in `~/.loopscale/config.json`, or in `$XDG_CONFIG_HOME/loopscale/config.json` when `XDG_CONFIG_HOME` is set (#20)
- `loopscale deploy` deploys the current project; running `loopscale` with no subcommand does the same (#20)
- `loopscale status`, `logs`, `rollback`, `promote`, `cancel` and `validate` inspect and manage releases and builds (#20)
- Command groups `project`, `env`, `preview`, `build`, `domain`, `secret`, `team`, `storage`, `billing` and `auth`, plus `connect`, `disconnect`, `scale`, `audit` and `doctor` (#20)
- `--json` output on every command and a fixed exit-code table: 0 success, 1 usage, 2 build, 3 deploy, 4 auth, 5 partial (#20)
- `LOOPSCALE_*` environment variables: `LOOPSCALE_TOKEN`, `LOOPSCALE_URL`, `LOOPSCALE_CLOUD_URL`, `LOOPSCALE_DASHBOARD_URL`, `LOOPSCALE_API_TIMEOUT`, `LOOPSCALE_UPLOAD_TIMEOUT`, `LOOPSCALE_DEPLOY_TIMEOUT`, `LOOPSCALE_DEBUG`, `LOOPSCALE_TRACING_ENABLED`, `LOOPSCALE_OTEL_ENDPOINT` and `LOOPSCALE_ENV` (#20)
- Sign-in and sign-up hints point at the dashboard `https://app.getloopscale.com` unless `LOOPSCALE_DASHBOARD_URL` is set (#20)
