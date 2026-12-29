// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type { LoopScaleYamlApp } from './loopscale-yaml';
import { resolveApp } from '../descriptor/descriptor';

/** How the image is built. The platform builds every app from its runtime and start. */
export type BuildStrategy = 'dockerfile' | 'buildpack' | 'custom';

/**
 * AppUnit is a fully resolved app — all fields required, ready for build plan generation.
 * This is the normalization boundary: before AppUnit, data comes from parsing and heuristics.
 * After AppUnit, everything is deterministic.
 */
export type RenderMode = 'static' | 'server';

export interface AppAutoscaling {
  min: number;       // default: 1
  max: number;       // default: 3
  targetCPU: number; // default: 80
}

export interface AppUnit {
  name: string;
  type: 'server' | 'worker' | 'run' | 'frontend';
  path: string;
  framework: string;
  runtime: string;                    // services.json runtime ("python" | "node") — the build-strategy key the API dispatches on (F-dom-2). Enriched from .loopscale/services.json at deploy time.
  start: string;                      // services.json start command (canonical Dockerfile CMD). Enriched from .loopscale/services.json at deploy time.
  healthcheck: string;                // the path the platform probes for readiness; empty means the API's default, /health. A manifest found at deploy time overrides it.
  port: number | null;
  build: BuildStrategy;
  dockerfile: string | null;          // resolved Dockerfile path (relative to app path)
  rendering: RenderMode;              // v2: "static" (CDN) or "server" (container). MEET-009.
  env: Record<string, string>;
  secrets: string[];
  replicas: number;                   // desired replica count (default: 1)
  autoscaling: AppAutoscaling | null; // HPA configuration (null = no autoscaling)
  timeout: number;                    // seconds a run may take; 0 for a server and a worker
}

/**
 * normalizeApp resolves an app of loopscale.yaml into a fully populated AppUnit, with the
 * defaults of the descriptor schema: type server, path ".", port 8080 for a server,
 * one replica, and autoscaling min 1, max 3, targetCPU 80.
 */
export function normalizeApp(name: string, raw: LoopScaleYamlApp): AppUnit {
  // The defaults are the descriptor's (src/descriptor), the ones a push applies.
  const app = resolveApp(raw);
  return {
    name,
    type: app.type,
    path: app.path,
    // The platform builds every app from its runtime and start; nothing else selects a build.
    framework: 'custom',
    // The descriptor's own values; a manifest found at deploy time overrides them.
    runtime: app.runtime,
    start: app.start,
    healthcheck: app.type === 'run' ? '' : (raw.healthcheck ?? ''),
    port: app.type === 'server' ? app.port : null,
    build: 'buildpack',
    dockerfile: null,
    rendering: 'server',
    env: {},
    secrets: app.secrets,
    replicas: app.replicas === 0 ? 1 : app.replicas,
    autoscaling: app.autoscaling,
    timeout: app.timeout,
  };
}

/**
 * normalizeApps converts all apps from a LoopScaleYaml into AppUnit[].
 * Optionally filters by selected app names.
 */
export function normalizeApps(
  apps: Record<string, LoopScaleYamlApp>,
  selectedNames?: string[],
): AppUnit[] {
  const names = selectedNames ?? Object.keys(apps);
  return names.map((name) => normalizeApp(name, apps[name]));
}
