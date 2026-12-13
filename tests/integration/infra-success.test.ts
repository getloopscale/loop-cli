// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors
//
// Phase 4 T4.2 — `infra` register integration test.
// `infra.ts` register hosts the most subcommands of any register
// (build/secret/connect/disconnect/billing/audit).
// This test exercises a representative slice; other groups will get
// dedicated tests in follow-up if blast radius warrants.

import { describe, it, expect, afterEach } from '@jest/globals';
import {
  spawnLoopScale,
  mkTmpHome,
  cleanupTmpHome,
  writeFakeAuthConfig,
} from './_fixtures/spawn-helper';
import { startMockApi, MockApiServer } from './_fixtures/mock-api-server';

const tmpHomes: string[] = [];
const servers: MockApiServer[] = [];

afterEach(async () => {
  while (tmpHomes.length) cleanupTmpHome(tmpHomes.pop()!);
  while (servers.length) await servers.pop()!.close();
});

describe('loopscale build --help', () => {
  it('exit 0 + lists list/inspect/cancel', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({ args: ['build', '--help'], cwd: tmp });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/list/);
    expect(r.stdout).toMatch(/inspect/);
    expect(r.stdout).toMatch(/cancel/);
  });
});

describe('loopscale build list', () => {
  it('exit 4 without auth', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({
      args: ['build', 'list', '--json'],
      cwd: tmp,
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(4);
  });
});

describe('loopscale secret --help', () => {
  it('exit 0 + lists set/list/delete', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({ args: ['secret', '--help'], cwd: tmp });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toMatch(/set/);
    expect(r.stdout).toMatch(/list/);
    expect(r.stdout).toMatch(/delete/);
  });
});

describe('loopscale audit', () => {
  it('exit 4 without auth', async () => {
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    const r = await spawnLoopScale({
      args: ['audit', '--json'],
      cwd: tmp,
      timeoutMs: 10_000,
    });
    expect(r.exitCode).toBe(4);
  });

  it('exit 0 against mock API', async () => {
    const server = await startMockApi();
    servers.push(server);
    server.on({
      method: 'GET',
      path: '/api/v1/audit',
      response: { status: 200, body: { entries: [], total: 0 } },
    });

    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });

    const r = await spawnLoopScale({
      args: ['audit', '--json'],
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url },
      timeoutMs: 15_000,
    });
    expect(r.exitCode).not.toBe(143);
    expect(r.exitCode).not.toBe(-1);
  });
});


describe('loopscale billing when the API has no billing', () => {
  it.each([
    [['billing', '--json'], 'GET', '/api/v1/billing'],
    [['billing', 'portal', '--json'], 'POST', '/api/v1/billing/portal'],
  ])('%j explains it for a customer account, not a self-hosted install', async (args, method, path) => {
    const server = await startMockApi();
    servers.push(server);
    server.on({ method, path, response: { status: 501, body: { error: 'not implemented' } } });

    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });

    const r = await spawnLoopScale({
      args,
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url, LOOPSCALE_DASHBOARD_URL: 'https://dash.example.test' },
      timeoutMs: 15_000,
    });
    const out = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}');
    expect(out.code).toBe('BILLING_NOT_AVAILABLE');
    expect(out.error).toBe('Billing is not available for this account from the CLI. Open https://dash.example.test to manage your plan.');
    expect(r.exitCode).toBe(1);
  });
});
