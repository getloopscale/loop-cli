// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type { AppAutoscaling, SubmitBuildInput } from './deploy-types';

/** One app of the `POST /api/v1/builds` body. Empty values are left out. */
export interface BuildRequestApp {
  name: string;
  type?: string;
  port?: number;
  path?: string;
  framework?: string;
  runtime?: string;
  start?: string;
  healthcheck?: string;
  build?: string;
  rendering?: string;
  secrets?: string[];
  replicas?: number;
  autoscaling?: AppAutoscaling;
  timeout_seconds?: number;
}

export type BuildRequestBody = {
  project_id: string;
  environment: string;
  commit_sha: string;
  no_cache?: true;
  apps: BuildRequestApp[];
};

/**
 * The body of `POST /api/v1/builds`. A field the app does not set is omitted, so an API
 * that predates it keeps its default: without `healthcheck` the API probes /health.
 */
export function buildRequestBody(input: SubmitBuildInput): BuildRequestBody {
  return {
    project_id: input.project,
    environment: input.environment,
    commit_sha: input.commitSha,
    ...(input.noCache ? { no_cache: true as const } : {}),
    apps: input.apps.map((a) => ({
      name: a.name,
      ...(a.type ? { type: a.type } : {}),
      ...(a.port ? { port: a.port } : {}),
      ...(a.path ? { path: a.path } : {}),
      ...(a.framework ? { framework: a.framework } : {}),
      ...(a.runtime ? { runtime: a.runtime } : {}),
      ...(a.start ? { start: a.start } : {}),
      ...(a.healthcheck ? { healthcheck: a.healthcheck } : {}),
      ...(a.build ? { build: a.build } : {}),
      ...(a.rendering ? { rendering: a.rendering } : {}),
      ...(a.secrets && a.secrets.length > 0 ? { secrets: a.secrets } : {}),
      // B15 (CHG-2026-04-23-B15 / MEET-2026-04-23-059): forward scaling
      // config so the API can enforce plan caps and render Deployment/HPA.
      ...(a.replicas != null ? { replicas: a.replicas } : {}),
      ...(a.autoscaling ? { autoscaling: a.autoscaling } : {}),
      // The most seconds a run may take; the API refuses a run without it.
      ...(a.timeoutSeconds ? { timeout_seconds: a.timeoutSeconds } : {}),
    })),
  };
}
