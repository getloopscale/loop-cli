// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// Plan v1.1 T1.2 (loopscale-cli-vercel-like-ux) — deploy command consumes
// findServicesJson for the upload payload (NOT findLoopScaleYaml).

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DeployCommand } from '../../../src/commands/deploy';
import type { DeployDeps } from '../../../src/commands/deploy-types';
import { ApiError } from '../../../src/api/client';
import type { SourceSelection } from '../../../src/adapters/source-tree';

/** The entry an archive holds for bytes: git's blob hashes, as the pack records them. */
function packedFile(bytes: Buffer): { sha1: string; sha256: string; executable: boolean } {
  const blob = (algorithm: string) => crypto.createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return { sha1: blob('sha1'), sha256: blob('sha256'), executable: false };
}

/** A selection of files whose rules leave nothing else out. */
function selectionOf(files: string[]): SourceSelection {
  return { files, excludes: () => false };
}

interface SSEEvent {
  type: string;
  data: Record<string, unknown>;
}

function createMockDeps(overrides: Partial<DeployDeps> = {}): DeployDeps {
  return {
    getToken: jest.fn().mockReturnValue('test-token'),
    findLoopScaleYaml: jest.fn().mockReturnValue({
      path: '/project/loopscale.yaml',
      content: {
        project: 'my-saas',
        apps: {
          api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000 },
        },
      },
    }),
    findServicesJson: jest.fn().mockReturnValue({ path: '/project/.loopscale/services.json' }),
    // A file on disk is read as it is; the mocks' paths that are not on disk read as an empty manifest.
    readServicesJson: jest.fn((p: string) => (fs.existsSync(p) ? fs.readFileSync(p) : Buffer.from('{}'))),
    hasLockfile: jest.fn().mockReturnValue(true),
    selectSource: jest.fn().mockReturnValue(selectionOf(['package.json', 'src/index.js'])),
    getSourceProvenance: jest.fn().mockReturnValue({ commit: 'abc1234abc1234abc1234abc1234abc1234abc12', treeModified: false }),
    createSourceBundle: jest.fn().mockResolvedValue({ path: '/tmp/bundle.bundle', size: 1024, files: new Map(), dispose: () => undefined }),
    uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'abc1234', apps: ['api'] }),
    submitBuild: jest.fn().mockResolvedValue({ build_id: 'b1', deploy_id: 'd1', status: 'queued' }),
    connectSSE: jest.fn().mockImplementation((_buildId: string, onEvent: (e: SSEEvent) => void) => {
      onEvent({
        type: 'deploy.completed',
        data: {
          deploy_id: 'd1', status: 'success', duration_seconds: 1,
          apps: [{ name: 'api', status: 'deployed', url: 'https://api.test', build_duration_seconds: 1 }],
        },
      });
      return { close: jest.fn() };
    }),
    getSecrets: jest.fn().mockResolvedValue([]),
    generateIdempotencyKey: jest.fn().mockReturnValue('k1'),
    writeTo: jest.fn(),
    writeError: jest.fn(),
    isCI: false,
    ...overrides,
  };
}

describe('Plan v1.1 T1.2 — deploy uses findServicesJson for upload payload', () => {
  it('uploads the bytes of .loopscale/services.json (NOT loopscale.yaml), read once', async () => {
    const uploadSource = jest.fn().mockResolvedValue({ commit_sha: 'sha', apps: ['api'] });
    const deps = createMockDeps({ uploadSource });
    const cmd = new DeployCommand(deps);
    await cmd.execute({ env: 'production', json: true });

    expect(deps.readServicesJson).toHaveBeenCalledWith('/project/.loopscale/services.json');
    expect(deps.readServicesJson).not.toHaveBeenCalledWith(expect.stringContaining('loopscale.yaml'));
    expect(uploadSource).toHaveBeenCalled();
    expect(uploadSource.mock.calls[0][1]).toBe((deps.readServicesJson as jest.Mock).mock.results[0].value);
  });

  it('builds the manifest from the descriptor when the project has no services.json', async () => {
    let uploaded: Record<string, unknown> | null = null;
    const uploadSource = jest.fn().mockImplementation(async (_bundle: string, manifest: Buffer) => {
      uploaded = JSON.parse(manifest.toString('utf-8'));
      return { commit_sha: 'sha', apps: ['web'] };
    });
    const submitBuild = jest.fn().mockResolvedValue({ build_id: 'b1', deploy_id: 'd1', status: 'queued' });
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml',
        content: { project: 'hello', apps: { web: { path: '.', port: 8080, runtime: 'node', start: 'node server.js' } } },
      }),
      findServicesJson: jest.fn().mockReturnValue(null),
      uploadSource,
      submitBuild,
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: true });

    expect(exit).toBe(0);
    expect(uploaded).toMatchObject({
      version: 2,
      project: 'hello',
      services: [{ name: 'web', runtime: 'node', port: 8080, start: 'node server.js' }],
    });
    const apps = submitBuild.mock.calls[0][0].apps;
    expect(apps[0]).toMatchObject({ name: 'web', runtime: 'node', start: 'node server.js' });
    // The generated manifest is never written to disk.
    expect(Buffer.isBuffer(uploadSource.mock.calls[0][1])).toBe(true);
  });

  // The deploy found no manifest and built one; a manifest that appears where it
  // looked before the pack would be in the archive while the upload sends the
  // built one. The deploy refuses instead of uploading two different manifests.
  it('refuses a services.json that appeared after it built the manifest', async () => {
    const writeErrorMessages: string[] = [];
    const uploadSource = jest.fn();
    const packed = { sha1: '0'.repeat(40), sha256: '0'.repeat(64), executable: false };
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml',
        content: { project: 'hello', apps: { web: { path: '.', port: 8080, runtime: 'node', start: 'node server.js' } } },
      }),
      findServicesJson: jest.fn().mockReturnValue(null),
      selectSource: jest.fn().mockReturnValue(selectionOf(['.loopzero/services.json', 'server.js'])),
      createSourceBundle: jest.fn().mockResolvedValue({
        path: '/tmp/bundle.tar.gz', size: 10, dispose: () => undefined,
        files: new Map([['.loopzero/services.json', packed], ['server.js', packed]]),
      }),
      uploadSource,
      writeError: jest.fn((msg: string) => { writeErrorMessages.push(msg); }),
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: false });

    expect(exit).toBe(1);
    expect(uploadSource).not.toHaveBeenCalled();
    expect(writeErrorMessages.join('\n')).toContain('/project/.loopzero/services.json appeared while the deploy read it');
  });

  // The deploy read loopzero.yaml because there was no loopscale.yaml. A
  // loopscale.yaml that appears before the pack would be the descriptor the
  // platform reads from the archive; the deploy refuses instead.
  it('refuses a higher descriptor that appeared after it read loopzero.yaml', async () => {
    const writeErrorMessages: string[] = [];
    const uploadSource = jest.fn();
    const read = Buffer.from('project: hello\n');
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopzero.yaml', fileName: 'loopzero.yaml', bytes: read,
        content: { project: 'hello', apps: { web: { path: '.', port: 8080, runtime: 'node', start: 'node server.js' } } },
      }),
      findServicesJson: jest.fn().mockReturnValue(null),
      selectSource: jest.fn().mockReturnValue(selectionOf(['loopscale.yaml', 'loopzero.yaml', 'server.js'])),
      createSourceBundle: jest.fn().mockResolvedValue({
        path: '/tmp/bundle.tar.gz', size: 10, dispose: () => undefined,
        // The archive holds the loopzero.yaml the deploy read, byte for byte, and
        // the loopscale.yaml that appeared beside it.
        files: new Map([
          ['loopscale.yaml', packedFile(Buffer.from('project: other\n'))],
          ['loopzero.yaml', packedFile(read)],
          ['server.js', packedFile(Buffer.from('server'))],
        ]),
      }),
      uploadSource,
      writeError: jest.fn((msg: string) => { writeErrorMessages.push(msg); }),
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: false });

    expect(exit).toBe(1);
    expect(uploadSource).not.toHaveBeenCalled();
    expect(writeErrorMessages.join('\n')).toContain('/project/loopscale.yaml appeared while the deploy read it');
  });

  // The other way round is not a conflict: the platform reads loopscale.yaml,
  // the one the deploy read, whatever lower descriptor sits beside it.
  it('uploads when a lower descriptor sits beside the loopscale.yaml it read', async () => {
    const uploadSource = jest.fn().mockResolvedValue({ commit_sha: 'sha', apps: ['web'] });
    const read = Buffer.from('project: hello\n');
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml', fileName: 'loopscale.yaml', bytes: read,
        content: { project: 'hello', apps: { web: { path: '.', port: 8080, runtime: 'node', start: 'node server.js' } } },
      }),
      findServicesJson: jest.fn().mockReturnValue(null),
      selectSource: jest.fn().mockReturnValue(selectionOf(['loopscale.yaml', 'loopzero.yaml', 'server.js'])),
      createSourceBundle: jest.fn().mockResolvedValue({
        path: '/tmp/bundle.tar.gz', size: 10, dispose: () => undefined,
        files: new Map([
          ['loopscale.yaml', packedFile(read)],
          ['loopzero.yaml', packedFile(Buffer.from('project: lower\n'))],
          ['server.js', packedFile(Buffer.from('server'))],
        ]),
      }),
      uploadSource,
    });

    await new DeployCommand(deps).execute({ env: 'production', json: true });

    expect(uploadSource).toHaveBeenCalled();
  });

  // The archive is removed after the upload. A removal that fails must not
  // turn a confirmed upload into a failed deploy: the deploy keeps its outcome
  // and reports the leftover archive on its own.
  it('keeps the outcome of a confirmed upload when the archive cannot be removed', async () => {
    const writeErrorMessages: string[] = [];
    const uploadSource = jest.fn().mockResolvedValue({ commit_sha: 'sha', apps: ['api'] });
    const deps = createMockDeps({
      createSourceBundle: jest.fn().mockResolvedValue({
        path: '/tmp/loopscale-source-x/source.tar.gz', size: 10, files: new Map(),
        dispose: () => { throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }); },
      }),
      uploadSource,
      writeError: jest.fn((msg: string) => { writeErrorMessages.push(msg); }),
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: false });

    expect(uploadSource).toHaveBeenCalled();
    expect(exit).toBe(0);
    const said = writeErrorMessages.join('\n');
    expect(said).toContain('/tmp/loopscale-source-x/source.tar.gz');
    expect(said).toContain('EBUSY');
  });

  it('starts no build when the API predates source archives', async () => {
    const writeErrorMessages: string[] = [];
    const submitBuild = jest.fn();
    const deps = createMockDeps({
      uploadSource: jest.fn().mockRejectedValue(new ApiError(
        'The LoopScale API at http://api.test does not take source archives yet', 1, 200, 'API_INCOMPATIBLE')),
      submitBuild,
      writeError: jest.fn((msg: string) => { writeErrorMessages.push(msg); }),
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: false });

    expect(exit).toBe(1);
    expect(submitBuild).not.toHaveBeenCalled();
    expect(writeErrorMessages.join('\n')).toContain('does not take source archives yet');
  });

  it('says what the descriptor lacks when no manifest can be built from it', async () => {
    const writeErrorMessages: string[] = [];
    const uploadSource = jest.fn();
    const deps = createMockDeps({
      findServicesJson: jest.fn().mockReturnValue(null),
      uploadSource,
      writeError: jest.fn((msg: string) => { writeErrorMessages.push(msg); }),
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: false });

    expect(exit).toBe(1);
    expect(uploadSource).not.toHaveBeenCalled();
    const said = writeErrorMessages.join('\n');
    expect(said).toContain("App 'api' declares no runtime");
    expect(said).not.toMatch(/loopzero/i);
  });

  it('still reads loopscale.yaml for app-shape (regression — both deps coexist)', async () => {
    const findLoopScaleYaml = jest.fn().mockReturnValue({
      path: '/project/loopscale.yaml',
      content: { project: 'my-saas', apps: { api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000 } } },
    });
    const deps = createMockDeps({ findLoopScaleYaml });
    const cmd = new DeployCommand(deps);
    await cmd.execute({ env: 'production', json: true });
    expect(findLoopScaleYaml).toHaveBeenCalled();
  });

  it('forwards --services-json override to findServicesJson (EC-4)', async () => {
    const findServicesJson = jest.fn().mockReturnValue({ path: '/custom/out/services.json' });
    const deps = createMockDeps({ findServicesJson });
    const cmd = new DeployCommand(deps);
    await cmd.execute({ env: 'production', json: true, servicesJson: '/custom/out/services.json' });
    expect(findServicesJson).toHaveBeenCalledWith('/project', '/custom/out/services.json');
  });

  it('exits with SERVICES_JSON_OVERRIDE_INVALID when override target absent', async () => {
    const findServicesJson = jest.fn(() => {
      const err = new Error('--services-json /nope: file not found.');
      (err as Error & { code?: string }).code = 'SERVICES_JSON_OVERRIDE_INVALID';
      throw err;
    });
    const deps = createMockDeps({ findServicesJson });
    const cmd = new DeployCommand(deps);
    const exit = await cmd.execute({ env: 'production', json: true, servicesJson: '/nope' });
    expect(exit).toBe(1);
  });
});

// EC-9 typecheck-safety. promote / rollback / validate registrations build
// DeployDeps without findServicesJson because they don't upload bundles. The
// interface marks findServicesJson optional — if anyone makes it required,
// the next assignment won't compile and this file fails tsc.
describe('Plan v1.1 EC-9 — findServicesJson is optional in DeployDeps', () => {
  it('compiles a DeployDeps shape without findServicesJson (promote/rollback/validate parity)', () => {
    const depsWithoutFindServicesJson: DeployDeps = {
      getToken: () => null,
      findLoopScaleYaml: () => null,
      hasLockfile: () => false,
      selectSource: () => selectionOf([]),
      getSourceProvenance: async () => ({ commit: null, treeModified: false }),
      createSourceBundle: async () => ({ path: '/tmp/bundle', size: 1024, files: new Map(), dispose: () => undefined }),
      readServicesJson: () => Buffer.from('{}'),
      uploadSource: async () => ({ commit_sha: `ch-${'d'.repeat(64)}`, apps: [] as string[], source_digest: 'd'.repeat(64), source_size: 10 }),
      submitBuild: async () => ({ build_id: '', stream_url: '' }),
      connectSSE: () => ({ close: () => undefined }),
      getSecrets: async () => [],
      generateIdempotencyKey: () => '',
      writeTo: () => undefined,
      writeError: () => undefined,
      isCI: false,
    };
    expect(depsWithoutFindServicesJson.findServicesJson).toBeUndefined();
  });
});

// simplify-deploy-loopzero-runtime-wiring T3.1a (F-dom-2) — the deploy build
// payload MUST carry each app's services.json `runtime` (the API now dispatches
// the build strategy on it). These tests use a REAL services.json on disk so the
// enrichment block actually runs (the mocks above point at a non-existent path,
// so the fs.readFileSync is swallowed — exactly the gap /review flagged).
describe('T3.1a — deploy carries services.json runtime into the build payload', () => {
  let tmpRoot: string;
  let servicesJsonPath: string;

  function writeServices(services: Array<{ name: string; runtime?: string }>): void {
    fs.mkdirSync(path.join(tmpRoot, '.loopscale'), { recursive: true });
    servicesJsonPath = path.join(tmpRoot, '.loopscale', 'services.json');
    fs.writeFileSync(servicesJsonPath, JSON.stringify({ version: 2, project: 'my-saas', services }));
  }

  function depsWithLoopScaleApps(
    apps: Record<string, { path: string; framework: string; type: string; port: number }>,
    overrides: Partial<DeployDeps> = {},
  ): DeployDeps {
    return createMockDeps({
      // projectRoot '/project' does NOT exist on disk → skipFs=true → validateConfig
      // path-existence checks are skipped (same as the existing tests). Only the
      // services.json path below is real, so the runtime-enrichment readFileSync runs.
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml',
        content: { project: 'my-saas', apps },
      }),
      findServicesJson: jest.fn().mockReturnValue({ path: servicesJsonPath }),
      uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'sha', apps: Object.keys(apps) }),
      ...overrides,
    });
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-rw-'));
  });
  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('enriches every app from services.json (all matched → no unmatched warning, human mode)', async () => {
    // Both apps are present in services.json → the enrichment matches both and
    // sets unit.runtime, so NO "no services.json runtime" warning fires. This is
    // the inverse of the unmatched-warning test: it proves the match-and-enrich
    // path runs against a REAL services.json (the gap /review flagged — the other
    // mocks point at a non-existent path so the enrichment is silently caught).
    writeServices([
      { name: 'api', runtime: 'python' },
      { name: 'web', runtime: 'node' },
    ]);
    const writeError = jest.fn();
    const deps = depsWithLoopScaleApps(
      {
        api: { path: 'apps/api', framework: 'fastapi', type: 'server', port: 8000 },
        web: { path: 'apps/web', framework: 'express', type: 'server', port: 3000 },
      },
      { writeError },
    );
    await new DeployCommand(deps).execute({ env: 'production' }); // human mode

    const warned = writeError.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toMatch(/no services\.json runtime/i);
  });

  it('warns (human mode) when a loopscale.yaml app has no matching services.json runtime', async () => {
    writeServices([{ name: 'api', runtime: 'python' }]); // 'worker' is absent
    const writeError = jest.fn();
    const deps = depsWithLoopScaleApps(
      {
        api: { path: 'apps/api', framework: 'fastapi', type: 'server', port: 8000 },
        worker: { path: 'apps/worker', framework: 'custom', type: 'worker', port: 0 },
      },
      { writeError },
    );
    await new DeployCommand(deps).execute({ env: 'production' }); // human mode (no json)

    const warned = writeError.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/worker/);
    expect(warned).toMatch(/services\.json runtime/i);
  });

  it('suppresses the unmatched-app warning under --json', async () => {
    writeServices([{ name: 'api', runtime: 'python' }]);
    const writeError = jest.fn();
    const deps = depsWithLoopScaleApps(
      {
        api: { path: 'apps/api', framework: 'fastapi', type: 'server', port: 8000 },
        worker: { path: 'apps/worker', framework: 'custom', type: 'worker', port: 0 },
      },
      { writeError },
    );
    await new DeployCommand(deps).execute({ env: 'production', json: true });

    const warned = writeError.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).not.toMatch(/no services\.json runtime/i);
  });
});

// getloopscale/loop-cli#82: the API probes the path each app declares as `healthcheck`
// (loop-runtime #404). A deploy must carry it from the manifest or the descriptor, and
// refuse a path the API would answer with 400 INVALID_HEALTHCHECK before uploading.
describe('deploy carries each app healthcheck into the build request', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-hc-'));
  });
  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function manifestWith(services: Array<Record<string, unknown>>): string {
    const file = path.join(tmpRoot, 'services.json');
    fs.writeFileSync(file, JSON.stringify({ version: 2, project: 'hello', services }));
    return file;
  }

  const descriptorApps = {
    web: { path: '.', port: 8080, runtime: 'node', start: 'node server.js' },
  };

  it('sends the healthcheck services.json declares', async () => {
    const submitBuild = jest.fn().mockResolvedValue({ build_id: 'b1', stream_url: '/s' });
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({ path: '/project/loopscale.yaml', content: { project: 'hello', apps: descriptorApps } }),
      findServicesJson: jest.fn().mockReturnValue({
        path: manifestWith([{ name: 'web', runtime: 'node', start: 'node server.js', healthcheck: '/' }]),
      }),
      submitBuild,
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: true });

    expect(exit).toBe(0);
    expect(submitBuild.mock.calls[0][0].apps[0].healthcheck).toBe('/');
  });

  it('sends the healthcheck the descriptor declares when the project ships no services.json', async () => {
    const submitBuild = jest.fn().mockResolvedValue({ build_id: 'b1', stream_url: '/s' });
    let uploaded: { services: Array<{ healthcheck: string }> } | null = null;
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({
        path: '/project/loopzero.yaml',
        fileName: 'loopzero.yaml',
        content: { project: 'hello', apps: { web: { ...descriptorApps.web, healthcheck: '/ready' } } },
      }),
      findServicesJson: jest.fn().mockReturnValue(null),
      uploadSource: jest.fn().mockImplementation(async (_bundle: string, manifest: Buffer) => {
        uploaded = JSON.parse(manifest.toString('utf-8'));
        return { commit_sha: 'sha', apps: ['web'] };
      }),
      submitBuild,
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production', json: true });

    expect(exit).toBe(0);
    expect(submitBuild.mock.calls[0][0].apps[0].healthcheck).toBe('/ready');
    expect(uploaded!.services[0].healthcheck).toBe('/ready');
  });

  it('sends no healthcheck when neither file declares one', async () => {
    const submitBuild = jest.fn().mockResolvedValue({ build_id: 'b1', stream_url: '/s' });
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({ path: '/project/loopscale.yaml', content: { project: 'hello', apps: descriptorApps } }),
      findServicesJson: jest.fn().mockReturnValue({
        path: manifestWith([{ name: 'web', runtime: 'node', start: 'node server.js' }]),
      }),
      submitBuild,
    });

    await new DeployCommand(deps).execute({ env: 'production', json: true });

    expect(submitBuild.mock.calls[0][0].apps[0].healthcheck).toBeUndefined();
  });

  it('refuses a services.json healthcheck the API would refuse, before uploading', async () => {
    const uploadSource = jest.fn();
    const writeError = jest.fn();
    const deps = createMockDeps({
      findLoopScaleYaml: jest.fn().mockReturnValue({ path: '/project/loopscale.yaml', content: { project: 'hello', apps: descriptorApps } }),
      findServicesJson: jest.fn().mockReturnValue({
        path: manifestWith([{ name: 'web', runtime: 'node', start: 'node server.js', healthcheck: 'health' }]),
      }),
      uploadSource,
      writeError,
    });

    const exit = await new DeployCommand(deps).execute({ env: 'production' });

    expect(exit).toBe(1);
    expect(uploadSource).not.toHaveBeenCalled();
    const said = writeError.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain(
      `App 'web': invalid healthcheck in services.json: healthcheck must be an HTTP path starting with '/', got "health". Set it to the path your server answers with 200, such as /health.`,
    );
  });
});
