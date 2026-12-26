// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

// scripts/descriptor-check.mjs (#151): without GITHUB_TOKEN it reads loop-runtime with git,
// so the result depends on the files and not on the unauthenticated API quota of the
// address; with GITHUB_TOKEN a spent rate limit is reported as such, not as a drift.
// A local bare repository stands in for loop-runtime and a local server for the API,
// so nothing here goes to the network.

import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

jest.setTimeout(30_000);

const ROOT = path.join(__dirname, '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'descriptor-check.mjs');
const SCHEMA = 'api/internal/descriptor/loopscale.schema.json';
const CORPUS = 'api/internal/descriptor/testdata/corpus';
const LOCAL_CORPUS = path.join(ROOT, 'tests', 'contract', 'descriptor-corpus');

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim();
}

// A bare repository holding the schema and corpus at the loop-runtime paths, after `edit`
// changed the work tree; answers the file:// URL and the commit.
function upstreamRepo(base: string, edit: (work: string) => void): { url: string; commit: string } {
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, CORPUS), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'src', 'descriptor', 'loopscale.schema.json'), path.join(work, SCHEMA));
  for (const name of fs.readdirSync(LOCAL_CORPUS)) {
    fs.copyFileSync(path.join(LOCAL_CORPUS, name), path.join(work, CORPUS, name));
  }
  edit(work);
  git(work, 'init', '--quiet');
  git(work, 'add', '-A');
  git(work, 'commit', '--quiet', '-m', 'corpus');
  const commit = git(work, 'rev-parse', 'HEAD');
  const bare = path.join(base, 'loop-runtime.git');
  git(base, 'clone', '--quiet', '--bare', work, bare);
  git(bare, 'config', 'uploadpack.allowFilter', 'true');
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  return { url: `file://${bare}`, commit };
}

function runCheck(args: string[], env: Record<string, string | undefined>): Promise<Run> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV };
  delete childEnv.GITHUB_TOKEN;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: childEnv }, (err, stdout, stderr) => {
      const code = err ? ((err as { code?: number }).code ?? 1) : 0;
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });
}

// A local stand-in for the GitHub API that counts requests and answers with `reply`.
async function apiServer(
  reply: (res: http.ServerResponse) => void,
): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server = http.createServer((_req, res) => {
    count++;
    reply(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => count,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('descriptor-check', () => {
  let base: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'descriptor-check-test-'));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('passes when the local bare repository holds the same files', async () => {
    const repo = upstreamRepo(base, () => undefined);
    const run = await runCheck([repo.commit], { DESCRIPTOR_UPSTREAM_GIT: repo.url });
    expect(run.stderr).toBe('');
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/^The descriptor schema and its \d+ corpus files match /);
  });

  it('finds a drifted and a missing file against a local bare repository', async () => {
    const drifted = fs.readdirSync(LOCAL_CORPUS).sort()[0];
    const repo = upstreamRepo(base, (work) => {
      fs.appendFileSync(path.join(work, CORPUS, drifted), '\n# changed upstream\n');
      fs.writeFileSync(path.join(work, CORPUS, 'zz-new-upstream-case.yaml'), 'apps: {}\n');
    });
    const run = await runCheck([repo.commit], { DESCRIPTOR_UPSTREAM_GIT: repo.url });
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(`tests/contract/descriptor-corpus/${drifted}: differs from loop-runtime ${CORPUS}/${drifted}`);
    expect(run.stderr).toContain(
      `tests/contract/descriptor-corpus/zz-new-upstream-case.yaml: missing; loop-runtime has ${CORPUS}/zz-new-upstream-case.yaml`,
    );
  });

  it('makes no API request without GITHUB_TOKEN', async () => {
    const repo = upstreamRepo(base, () => undefined);
    const api = await apiServer((res) => res.writeHead(500).end());
    try {
      const run = await runCheck([repo.commit], {
        DESCRIPTOR_UPSTREAM_GIT: repo.url,
        GITHUB_API_URL: api.url,
        GITHUB_TOKEN: undefined,
      });
      expect(run.code).toBe(0);
      expect(api.requests()).toBe(0);
    } finally {
      await api.close();
    }
  });

  it('a 403 with the rate limit spent says rate limit and the reset time', async () => {
    const reset = 1798284000; // 2026-12-26T11:20:00Z
    const api = await apiServer((res) =>
      res
        .writeHead(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })
        .end('{"message":"API rate limit exceeded"}'),
    );
    try {
      const run = await runCheck(['abc123'], { GITHUB_API_URL: api.url, GITHUB_TOKEN: 'test-token' });
      expect(run.code).not.toBe(0);
      expect(api.requests()).toBe(1);
      expect(run.stderr).toContain('rate limit');
      expect(run.stderr).toContain(new Date(reset * 1000).toISOString());
      expect(run.stderr).not.toContain('differs from');
    } finally {
      await api.close();
    }
  });

  it('a 429 says rate limit', async () => {
    const api = await apiServer((res) => res.writeHead(429, { 'retry-after': '60' }).end());
    try {
      const run = await runCheck(['abc123'], { GITHUB_API_URL: api.url, GITHUB_TOKEN: 'test-token' });
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('rate limit');
      expect(run.stderr).toContain('in 60 seconds');
    } finally {
      await api.close();
    }
  });
});
