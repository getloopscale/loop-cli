// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors
//
// The CLI has no default API URL (#92). Commands that call the API refuse up
// front when LOOPSCALE_URL is not set, the local commands keep working, and a
// connection failure names the URL the CLI tried.

import { describe, it, expect, afterEach, jest } from '@jest/globals';

jest.setTimeout(90_000);
import * as fs from 'fs';
import * as path from 'path';
import {
  spawnLoopScale,
  mkTmpHome,
  cleanupTmpHome,
  writeFakeAuthConfig,
  parseLastJsonLine,
} from './_fixtures/spawn-helper';

const UNREACHABLE = 'http://127.0.0.1:1';
const NO_URL = { LOOPSCALE_URL: '', LOOPSCALE_CLOUD_URL: '' };

const tmpHomes: string[] = [];
afterEach(() => {
  while (tmpHomes.length) cleanupTmpHome(tmpHomes.pop()!);
});

function home(): string {
  const tmp = mkTmpHome();
  tmpHomes.push(tmp);
  return tmp;
}

function writeProject(dir: string): void {
  fs.writeFileSync(path.join(dir, 'loopscale.yaml'), [
    'version: 1',
    'project: demo',
    'apps:',
    '  api:',
    '    path: .',
    '    framework: custom',
    '    type: server',
    '    build: dockerfile',
    '    port: 8080',
    '    runtime: node',
    '    start: node index.js',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22\n');
}

describe('without LOOPSCALE_URL', () => {
  it.each([
    [['whoami']],
    [['project', 'list']],
    [['status']],
    [['deploy']],
    [['login', '--token', 'x']],
    [['auth', 'refresh']],
    [[]],
  ])('loopscale %j refuses before calling the API', async (args) => {
    const tmp = home();
    writeFakeAuthConfig(tmp);
    writeProject(tmp);
    const r = await spawnLoopScale({ args, cwd: tmp, env: NO_URL, timeoutMs: 15_000 });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('LOOPSCALE_URL is not set.');
    expect(r.stderr).toContain('export LOOPSCALE_URL=https://');
  });

  it('reports the refusal as JSON with --json', async () => {
    const tmp = home();
    writeFakeAuthConfig(tmp);
    const r = await spawnLoopScale({ args: ['--json', 'whoami'], cwd: tmp, env: NO_URL, timeoutMs: 15_000 });
    expect(r.exitCode).toBe(1);
    const out = parseLastJsonLine(r.stdout);
    expect(out).toMatchObject({ code: 'API_URL_NOT_SET', exit_code: 1 });
    expect(String(out?.error)).toContain('LOOPSCALE_URL is not set.');
  });

  it.each([
    [['--help']],
    [['--version']],
    [['deploy', '--help']],
    [['validate']],
  ])('loopscale %j still works', async (args) => {
    const tmp = home();
    writeProject(tmp);
    const r = await spawnLoopScale({ args, cwd: tmp, env: NO_URL, timeoutMs: 15_000 });
    expect(r.exitCode).toBe(0);
    expect(r.stderr).not.toContain('LOOPSCALE_URL is not set');
  });

  it('loopscale init still writes loopscale.yaml', async () => {
    const tmp = home();
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node index.js' } }));
    const r = await spawnLoopScale({ args: ['init'], cwd: tmp, env: NO_URL, timeoutMs: 15_000 });
    expect(r.exitCode).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'loopscale.yaml'))).toBe(true);
  });

  it('loopscale doctor runs and fails the API check with the setup hint', async () => {
    const tmp = home();
    const r = await spawnLoopScale({ args: ['--json', 'doctor'], cwd: tmp, env: NO_URL, timeoutMs: 15_000 });
    const out = JSON.parse(r.stdout) as { checks: Array<{ name: string; status: string; detail?: string }> };
    const network = out.checks.find((c) => c.name === 'network');
    expect(network?.status).toBe('fail');
    expect(network?.detail).toContain('LOOPSCALE_URL is not set.');
  });
});

describe('connection errors name the URL the CLI tried', () => {
  it.each([
    [['login', '--token', 'x']],
    [['login', '--device-flow']],
    [['whoami']],
    [['deploy', '--no-wait']],
    [['storage', 'download', 'notes.txt']],
    [['doctor']],
  ])('loopscale %j', async (args) => {
    const tmp = home();
    writeFakeAuthConfig(tmp);
    writeProject(tmp);
    const r = await spawnLoopScale({ args, cwd: tmp, env: { LOOPSCALE_URL: UNREACHABLE }, timeoutMs: 60_000 });
    expect(r.exitCode).not.toBe(0);
    expect(`${r.stdout}\n${r.stderr}`).toContain(`Cannot reach the LoopScale API at ${UNREACHABLE}`);
  });
});

describe('loopscale doctor with a loopscale.yaml that does not parse', () => {
  it('fails the project check with the parse error (#104)', async () => {
    const tmp = home();
    fs.writeFileSync(path.join(tmp, 'loopscale.yaml'), 'project: [\n');
    const r = await spawnLoopScale({ args: ['--json', 'doctor'], cwd: tmp, timeoutMs: 30_000 });
    const out = JSON.parse(r.stdout) as { checks: Array<{ name: string; status: string; detail?: string; suggested_action?: string }> };
    const project = out.checks.find((c) => c.name === 'project_config');
    expect(project?.status).toBe('fail');
    expect(project?.detail).toMatch(/flow collection/);
    expect(project?.suggested_action).toBe('Fix loopscale.yaml, then run `loopscale validate`');
  });
});
