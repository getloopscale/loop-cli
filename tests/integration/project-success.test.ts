// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// Phase 4 T4.2 — `project` register integration test.

import { describe, it, expect, afterEach } from '@jest/globals';
import {
  spawnLoopScale,
  mkTmpHome,
  cleanupTmpHome,
  writeFakeAuthConfig,
  parseLastJsonLine,
} from './_fixtures/spawn-helper';
import { startMockApi, MockApiServer } from './_fixtures/mock-api-server';

const tmpHomes: string[] = [];
const servers: MockApiServer[] = [];

afterEach(async () => {
  while (tmpHomes.length) cleanupTmpHome(tmpHomes.pop()!);
  while (servers.length) await servers.pop()!.close();
});

describe('loopscale project --help', () => {
  it('exit 0 + lists subcommands', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({ args: ['project', '--help'], cwd: tmp });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/list/);
    expect(r.stdout).toMatch(/create/);
    expect(r.stdout).toMatch(/delete/);
  });
});

describe('loopscale project list', () => {
  it('exit 0 + JSON shape on success', async () => {
    const server = await startMockApi();
    servers.push(server);
    server.on({
      method: 'GET',
      path: '/api/v1/projects',
      response: {
        status: 200,
        body: { projects: [{ name: 'p1', plan: 'starter' }] },
      },
    });

    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });

    const r = await spawnLoopScale({
      args: ['project', 'list', '--json'],
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url },
      timeoutMs: 15_000,
    });

    expect(r.exitCode).toBe(0);
    const body = parseLastJsonLine(r.stdout);
    expect(body).not.toBeNull();
  });

  it('exit 4 without auth', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({
      args: ['project', 'list', '--json'],
      cwd: tmp,
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(4);
  });
});

describe('loopscale project delete', () => {
  it('waits for an accepted deletion through its status URL', async () => {
    const server = await startMockApi();
    servers.push(server);
    const deletion = {
      id: 'del-1',
      project: 'p1',
      environment: '',
      state: 'deleting',
      step: 'environments',
      attempts: 1,
      last_error: 'volume still attached',
      requested_at: '2026-12-20T10:00:00Z',
      updated_at: '2026-12-20T10:00:00Z',
      completed_at: null,
      status_url: '/api/v1/project-deletions/del-1',
    };
    server.on({
      method: 'DELETE',
      path: '/api/v1/projects/p1',
      response: { status: 202, body: deletion, headers: { Location: deletion.status_url } },
    });
    server.on({
      method: 'GET',
      path: '/api/v1/project-deletions/del-1',
      response: {
        status: 200,
        body: { ...deletion, state: 'deleted', last_error: '', completed_at: '2026-12-20T10:00:02Z' },
      },
    });

    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });

    const r = await spawnLoopScale({
      args: ['project', 'delete', 'p1', '--yes', '--json'],
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url },
      timeoutMs: 15_000,
    });

    expect(r.exitCode).toBe(0);
    const body = parseLastJsonLine(r.stdout);
    expect(body).toMatchObject({ status: 'deleted', state: 'deleted', id: 'del-1' });
    expect(r.stderr).toContain('volume still attached');
    expect(server.requests.map((q) => `${q.method} ${q.url}`)).toEqual([
      'DELETE /api/v1/projects/p1',
      'GET /api/v1/project-deletions/del-1',
    ]);
  });
});
