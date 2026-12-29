// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { normalizeApp, normalizeApps } from '../../../src/adapters/app-unit';

// The defaults are the descriptor schema's, the ones the API applies to a push.
describe('normalizeApp', () => {
  it('gives a server the defaults of the schema', () => {
    const unit = normalizeApp('api', { runtime: 'node', start: 'node server.js' });
    expect(unit).toEqual({
      name: 'api', type: 'server', path: '.', framework: 'custom', runtime: 'node', start: 'node server.js',
      healthcheck: '', port: 8080, build: 'buildpack', dockerfile: null, rendering: 'server', env: {},
      secrets: [], replicas: 1, autoscaling: null, timeout: 0,
    });
  });

  it('carries what the app declares', () => {
    const unit = normalizeApp('api', {
      runtime: 'python', start: 'python app.py', path: 'apps/api', port: 9000, healthcheck: '/ready',
      replicas: 3, secrets: ['API_KEY'],
    });
    expect(unit).toMatchObject({ path: 'apps/api', port: 9000, healthcheck: '/ready', replicas: 3, secrets: ['API_KEY'] });
  });

  it('gives a run its timeout, no port and no healthcheck', () => {
    const unit = normalizeApp('extract', { runtime: 'python', start: 'python extract.py', type: 'run', timeout: 900 });
    expect(unit).toMatchObject({ type: 'run', timeout: 900, port: null, healthcheck: '' });
  });

  it('gives a worker no port', () => {
    expect(normalizeApp('jobs', { runtime: 'node', start: 'node jobs.js', type: 'worker' }).port).toBeNull();
  });

  it('fills the autoscaling range the app leaves out', () => {
    const unit = normalizeApp('api', { runtime: 'node', start: 'x', autoscaling: { max: 5 } });
    expect(unit.autoscaling).toEqual({ min: 1, max: 5, targetCPU: 80 });
    expect(unit.replicas).toBe(1);
  });
});

describe('normalizeApps', () => {
  const apps = { api: { runtime: 'node' as const, start: 'a' }, web: { runtime: 'node' as const, start: 'b' } };

  it('normalizes every app', () => {
    expect(normalizeApps(apps).map((u) => u.name)).toEqual(['api', 'web']);
  });

  it('normalizes only the selected apps', () => {
    expect(normalizeApps(apps, ['web']).map((u) => u.name)).toEqual(['web']);
  });
});
