// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type { LoopScaleYamlResult } from '../adapters/loopscale-yaml';
import type { SourceArchive, SourceProvenance, SourceSelection } from '../adapters/source-tree';

export interface UploadResult {
  /** The reference the platform keeps the source under (ch-<digest>); a deploy names it. */
  commit_sha: string;
  apps: string[];
  /** The commit the source was taken from, as the upload sent it. */
  source_commit?: string;
  /** Whether the source differed from that commit. */
  source_tree_modified?: boolean;
  /** The sha256 of the archive the platform stored; commit_sha is ch-<this>. uploadSource refuses an answer without it. */
  source_digest: string;
  /** The size in bytes of that archive, a positive safe integer. */
  source_size: number;
}

// B15 (MEET-2026-04-23-059): scaling config sent to API.
// Either `replicas` OR `autoscaling` — never both (enforced by CLI validator
// and API orchestrator). Matches services.AppAutoscalingSpec field names.
export interface AppAutoscaling {
  min: number;
  max: number;
  target_cpu: number;
}

export interface AppInput {
  name: string;
  type: string;                        // "server" | "worker" | "frontend" (always resolved)
  port: number | null;
  path: string;
  framework: string;
  runtime?: string;                    // services.json runtime ("python" | "node") — the build-strategy key the API dispatches on (F-dom-2)
  start?: string;                      // services.json start command (canonical Dockerfile CMD, no heuristic fallback)
  healthcheck?: string;                // the path the API probes for readiness; omitted means /health
  build: string;                       // v2: "dockerfile" | "buildpack" | "custom"
  dockerfile: string | null;           // v2: Dockerfile path relative to app path
  rendering: string;                   // v2: "static" | "server" (Sprint 10)
  env: Record<string, string>;         // v2: build-time environment variables
  secrets: string[];
  replicas?: number;                   // B15: fixed replica count (omit when autoscaling is set)
  autoscaling?: AppAutoscaling;        // B15: HPA config (omit when replicas is set)
}

export interface SubmitBuildInput {
  project: string;
  environment: string;
  apps: AppInput[];
  idempotencyKey: string;
  commitSha: string;
  noCache?: boolean;
}

export interface SubmitBuildResult {
  build_id: string;
  stream_url: string;
}

export interface SSEEvent {
  type: string;
  data: DeployCompletedPayload | Record<string, unknown>;
}

export interface SSEConnection {
  close: () => void;
}

export interface AppResult {
  name: string;
  status: string;
  url?: string;
  custom_domain_urls?: string[]; // MEET-2026-04-05-033: Active custom domain URLs
  build_duration_seconds: number;
  error?: string;
}

export interface DeployCompletedPayload {
  deploy_id: string;
  status: string;
  duration_seconds: number;
  apps: AppResult[];
}

export interface BuildStatus {
  status: string;
  /** The build's error, as GET /api/v1/builds/{id} names it. */
  error?: string;
  /**
   * How the deploy of the build did, as GET /api/v1/builds/{id} reports it:
   * in_progress, succeeded, failed, superseded, rolling_back, rolled_back,
   * rollback_failed, cancelled or archived. Absent before the build has a release.
   */
  deploy_status?: string;
  /** Why the deploy failed, when deploy_status is failed and a reason was recorded. */
  deploy_error?: string;
}

export interface DeployDeps {
  getToken: () => string | null;
  findLoopScaleYaml: () => LoopScaleYamlResult | null;
  /**
   * Plan v1.1 T1.2 (loopscale-cli-vercel-like-ux) — locates the
   * `.loopscale/services.json` artifact for the upload payload. Optional in the
   * interface so `register/promote.ts`, `register/rollback.ts`, and
   * `register/validate.ts` keep compiling without injecting this dep (EC-9
   * absorbed — they don't upload bundles). The deploy command runtime-checks
   * presence and throws `IllegalStateError` when missing from the deploy
   * registration site. `overridePath` is the value of the `--services-json`
   * CLI flag (EC-4 absorbed).
   */
  findServicesJson?: (root: string, overridePath?: string) => { path: string } | null;
  /** Whether root, the directory of the descriptor, holds a lockfile. */
  hasLockfile: (root: string) => boolean;
  /** What a deploy of root uploads (adapters/source-tree): the one selection every step uses. */
  selectSource: (root: string) => SourceSelection;
  /** The commit checked out under root and whether the archive packed from the selection differs from it. */
  getSourceProvenance: (root: string, selection: SourceSelection, archive: SourceArchive) => Promise<SourceProvenance>;
  /** Packs the selected files of root as a tar.gz in a private temporary directory; the caller disposes of it. */
  createSourceBundle: (root: string, files: string[]) => Promise<SourceArchive>;
  /** Reads a services.json file; the deploy reads it once. */
  readServicesJson: (filePath: string) => Buffer;
  /** Uploads the archive at bundlePath with the services.json bytes the deploy read. */
  uploadSource: (bundlePath: string, servicesJson: Buffer, provenance: SourceProvenance) => Promise<UploadResult>;
  submitBuild: (input: SubmitBuildInput) => Promise<SubmitBuildResult>;
  connectSSE: (buildId: string, onEvent: (event: SSEEvent) => void) => SSEConnection;
  getSecrets: (project: string, environment: string) => Promise<string[]>;
  generateIdempotencyKey: (commitSha: string, project: string, environment: string, apps: string[]) => string;
  /** Check build state as fallback when SSE stream breaks. */
  getBuildStatus?: (buildId: string) => Promise<BuildStatus>;
  /** Waits between two reads of the build after the stream ended early. */
  sleep?: (ms: number) => Promise<void>;
  /** The clock the wait after an early stream end is measured with. */
  now?: () => number;
  /**
   * Beta Logs Gate Criterion 4 (UX) — best-effort auto-tail of the
   * last ~20 log lines when a deploy fails. The CLI invokes this in
   * the build.failed / deploy.sync_failed / deploy.delivery_failed
   * SSE branches BEFORE exiting, so the operator sees recent context
   * inline instead of having to run `loopscale logs --build <id>` as a
   * second step.
   *
   * Implementation MUST swallow errors and return null on failure —
   * auto-tail is opportunistic; the deploy command still exits with
   * the canonical reason + hint when the tail is unavailable.
   *
   * Optional: when undefined, the deploy command falls back to the
   * pre-Beta hint-only behavior.
   */
  fetchRecentBuildLogs?: (buildId: string) => Promise<import('./logs').LogsApiResponse | null>;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
  isCI: boolean;
  isTTY?: boolean;
}

export interface DeployOptions {
  env?: string;
  app?: string[];
  wait?: boolean;
  json?: boolean;
  noCache?: boolean;
  /**
   * Plan v1.1 T1.1 (EC-4) — explicit path to `.loopscale/services.json`. When set,
   * bypasses the walk-up discovery. Required when `loopscale.config.ts` declares
   * a custom `distDir` (e.g. emit lands at `out/services.json`).
   */
  servicesJson?: string;
}
