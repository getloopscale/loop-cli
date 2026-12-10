// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors
//
// `loopscale logs --runtime` against a server on loopback: the command has to
// open the runtime stream, print what arrives and exit when the server ends it
// (#78: the stream was built and never connected, so the command hung silently).

import { describe, it, expect, afterEach } from '@jest/globals';
import {
  spawnLoopScale,
  mkTmpHome,
  cleanupTmpHome,
  writeFakeAuthConfig,
  writeFakeLoopScaleYaml,
} from './_fixtures/spawn-helper';
import { startMockApi, MockApiServer } from './_fixtures/mock-api-server';

const tmpHomes: string[] = [];
const servers: MockApiServer[] = [];

afterEach(async () => {
  while (tmpHomes.length) cleanupTmpHome(tmpHomes.pop()!);
  while (servers.length) await servers.pop()!.close();
});

const streamBody = [
  'id: 1',
  'event: log',
  'data: {"timestamp":"2026-12-10T13:55:00Z","line":"{\\"msg\\":\\"request\\",\\"marker\\":\\"mk-runtime-line\\"}"}',
  '',
  'event: stream.done',
  'data: {}',
  '',
  '',
].join('\n');

async function serveRuntimeStream(project: string): Promise<MockApiServer> {
  const server = await startMockApi();
  servers.push(server);
  server.on({
    method: 'GET',
    path: `/api/v1/projects/${project}/logs/stream`,
    response: { status: 200, body: streamBody, headers: { 'Content-Type': 'text/event-stream' } },
  });
  return server;
}

describe('loopscale logs --runtime', () => {
  it('opens the runtime stream of the project, prints its lines and exits 0 when it ends', async () => {
    const server = await serveRuntimeStream('test-project');
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });
    writeFakeLoopScaleYaml(tmp);

    const r = await spawnLoopScale({
      args: ['logs', '--runtime', '--since', '10m'],
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url },
      timeoutMs: 15_000,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('mk-runtime-line');
    const streams = server.requests.filter((req) => req.url.includes('/logs/stream'));
    expect(streams).toHaveLength(1);
    const query = new URL(streams[0].url, server.url).searchParams;
    expect(query.get('env')).toBe('production');
    expect(query.get('since')).toBe('10m');
  }, 20_000);

  it('reads the project from --project over loopscale.yaml', async () => {
    const server = await serveRuntimeStream('other-project');
    const tmp = mkTmpHome();
    tmpHomes.push(tmp);
    writeFakeAuthConfig(tmp, { loopscaleUrl: server.url });
    writeFakeLoopScaleYaml(tmp);

    const r = await spawnLoopScale({
      args: ['logs', '--runtime', '--project', 'other-project', '--json'],
      cwd: tmp,
      env: { LOOPSCALE_URL: server.url },
      timeoutMs: 15_000,
    });

    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('mk-runtime-line');
    expect(server.requests.map((req) => new URL(req.url, server.url).pathname))
      .toContain('/api/v1/projects/other-project/logs/stream');
  }, 20_000);
});
