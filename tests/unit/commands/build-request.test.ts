// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// The body of `POST /api/v1/builds`. The API probes `apps[].healthcheck` and falls back
// to /health when the field is absent (loop-runtime #404), so the CLI must send it.

import { buildRequestBody } from '../../../src/commands/build-request';
import type { AppInput, SubmitBuildInput } from '../../../src/commands/deploy-types';

function app(overrides: Partial<AppInput> = {}): AppInput {
  return {
    name: 'web',
    type: 'server',
    port: 8080,
    path: '.',
    framework: 'node',
    runtime: 'node',
    start: 'node server.js',
    build: 'buildpack',
    dockerfile: null,
    rendering: 'server',
    env: {},
    secrets: [],
    ...overrides,
  };
}

function input(apps: AppInput[]): SubmitBuildInput {
  return { project: 'hello', environment: 'production', apps, commitSha: 'abc1234' };
}

describe('buildRequestBody', () => {
  it('sends the type and the timeout of a run, and no timeout for a server', () => {
    const body = buildRequestBody(input([app(), app({ name: 'extract', type: 'run', port: null, timeoutSeconds: 900 })]));
    expect(body.apps[1]).toMatchObject({ name: 'extract', type: 'run', timeout_seconds: 900 });
    expect(body.apps[1]).not.toHaveProperty('port');
    expect(body.apps[0]).not.toHaveProperty('timeout_seconds');
  });

  it('sends the healthcheck each app declares', () => {
    const body = buildRequestBody(input([app({ healthcheck: '/' }), app({ name: 'api', healthcheck: '/ready' })]));
    expect(body.apps.map((a) => a.healthcheck)).toEqual(['/', '/ready']);
  });

  it('leaves the healthcheck out when the app declares none, so older APIs keep probing /health', () => {
    const body = buildRequestBody(input([app(), app({ name: 'api', healthcheck: '' })]));
    for (const a of body.apps) {
      expect(a).not.toHaveProperty('healthcheck');
    }
  });

  it('keeps the fields the API already reads', () => {
    const body = buildRequestBody({ ...input([app({ secrets: ['DB_URL'], replicas: 2 })]), noCache: true });
    expect(body).toEqual({
      project_id: 'hello',
      environment: 'production',
      commit_sha: 'abc1234',
      no_cache: true,
      apps: [
        {
          name: 'web',
          type: 'server',
          port: 8080,
          path: '.',
          framework: 'node',
          runtime: 'node',
          start: 'node server.js',
          build: 'buildpack',
          rendering: 'server',
          secrets: ['DB_URL'],
          replicas: 2,
        },
      ],
    });
  });
});
