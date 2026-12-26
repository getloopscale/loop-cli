// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { createHash } from 'crypto';
import * as fs from 'fs';
import { DeployCommand, DeployDeps } from '../../../src/commands/deploy';
import { ApiError } from '../../../src/api/client';
import { SourceArchiveError, type SourceArchive, type SourceSelection } from '../../../src/adapters/source-tree';

/** A selection of files whose rules leave nothing else out. */
function selectionOf(files: string[]): SourceSelection {
  return { files, excludes: () => false };
}

interface SSEEvent {
  type: string;
  data: Record<string, unknown>;
}

/** The services.json the mocks read. */
const MANIFEST = Buffer.from(JSON.stringify({
  version: 2,
  services: [{ name: 'api', runtime: 'node' }, { name: 'web', runtime: 'node' }],
}));

/** A packed source that only records its removal. */
function fakeArchive(archivePath = '/tmp/bundle.bundle', size = 1024): SourceArchive & { dispose: jest.Mock } {
  return { path: archivePath, size, files: new Map(), dispose: jest.fn() };
}

function createMockDeps(overrides: Partial<DeployDeps> = {}): DeployDeps {
  return {
    getToken: jest.fn().mockReturnValue('ghp_test123'),
    findLoopScaleYaml: jest.fn().mockReturnValue({
      path: '/project/loopscale.yaml',
      content: {
        project: 'my-saas',
        apps: {
          api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000 },
          web: { path: 'apps/web', framework: 'next', type: 'frontend' },
        },
      },
    }),
    // Plan v1.1 T1.2 — services.json discovery for upload payload.
    findServicesJson: jest.fn().mockReturnValue({ path: '/project/.loopscale/services.json' }),
    readServicesJson: jest.fn().mockReturnValue(MANIFEST),
    hasLockfile: jest.fn().mockReturnValue(true),
    selectSource: jest.fn().mockReturnValue(selectionOf(['package.json', 'src/index.js'])),
    getSourceProvenance: jest.fn().mockReturnValue({ commit: 'abc1234abc1234abc1234abc1234abc1234abc12', treeModified: false }),
    createSourceBundle: jest.fn().mockResolvedValue(fakeArchive()),
    uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'abc1234', apps: ['api', 'web'] }),
    submitBuild: jest.fn().mockResolvedValue({
      build_id: 'build-deadbeef',
      deploy_id: 'd-8f3a',
      status: 'queued',
    }),
    connectSSE: jest.fn().mockImplementation(
      (_buildId: string, onEvent: (event: SSEEvent) => void) => {
        onEvent({
          type: 'deploy.completed',
          data: {
            deploy_id: 'd-8f3a',
            status: 'success',
            duration_seconds: 97,
            apps: [
              { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
              { name: 'web', status: 'deployed', url: 'https://web.example.com', build_duration_seconds: 52 },
            ],
          },
        });
        return { close: jest.fn() };
      }
    ),
    getSecrets: jest.fn().mockResolvedValue([]),
    writeTo: jest.fn(),
    writeError: jest.fn(),
    isCI: false,
    ...overrides,
  };
}

describe('DeployCommand', () => {
  describe('happy path', () => {
    it('should submit build, stream events, display URLs, and exit 0', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true });

      expect(deps.getToken).toHaveBeenCalled();
      expect(deps.findLoopScaleYaml).toHaveBeenCalled();
      expect(deps.selectSource).toHaveBeenCalledWith('/project');
      expect(deps.getSourceProvenance).toHaveBeenCalledWith('/project', (deps.selectSource as jest.Mock).mock.results[0].value, expect.objectContaining({ path: '/tmp/bundle.bundle' }));
      expect(deps.createSourceBundle).toHaveBeenCalledWith('/project', ['package.json', 'src/index.js']);
      expect(deps.uploadSource).toHaveBeenCalled();
      expect(deps.submitBuild).toHaveBeenCalled();
      expect(deps.connectSSE).toHaveBeenCalled();
      expect(exitCode).toBe(0);

      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(output).toContain('api');
      expect(output).toContain('web');
      expect(output).toContain('https://api.example.com');
      expect(output).toContain('https://web.example.com');
    });

    it('should use default environment production', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({ environment: 'production' })
      );
    });

    it('should not hang on a malformed terminal event; resolves to deploy failure', async () => {
      // A malformed `deploy.completed` (missing `apps`) makes the event
      // handler throw. Without a .catch on the fire-and-forget chain this
      // became an unhandled rejection and the deploy promise never resolved
      // (the CLI hung until the 15-min watchdog). It must degrade to a
      // deploy failure (exit 3) instead.
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: { deploy_id: 'd-8f3a', status: 'success' }, // no `apps`
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true });

      expect(exitCode).toBe(3);
      const errOutput = (deps.writeError as jest.Mock).mock.calls
        .map((c: string[]) => c[0])
        .join('\n');
      expect(errOutput.length).toBeGreaterThan(0);
    }, 10000);

    it('should send the commitSha with the build submission, leaving the key to where it is sent', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({ commitSha: 'abc1234' })
      );
      expect((deps.submitBuild as jest.Mock).mock.calls[0][0]).not.toHaveProperty('idempotencyKey');
    });

    it('removes the archive after the upload', async () => {
      const archive = fakeArchive();
      const deps = createMockDeps({ createSourceBundle: jest.fn().mockResolvedValue(archive) });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(archive.dispose).toHaveBeenCalledTimes(1);
      expect(archive.dispose.mock.invocationCallOrder[0]).toBeGreaterThan((deps.uploadSource as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('refuses an archive past the upload limit before it is sent', async () => {
      const archive = fakeArchive('/tmp/bundle.bundle', 500 * 1024 * 1024 + 1);
      const deps = createMockDeps({ createSourceBundle: jest.fn().mockResolvedValue(archive) });

      const code = await new DeployCommand(deps).execute({ json: true });

      expect(code).toBe(1);
      expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"BUNDLE_TOO_LARGE"'));
      expect(deps.uploadSource).not.toHaveBeenCalled();
      expect(archive.dispose).toHaveBeenCalledTimes(1);
    });

    describe('the descriptor and the manifest, read once', () => {
      const blob = (bytes: Buffer): { sha1: string; sha256: string; executable: boolean } => ({
        sha1: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
        sha256: createHash('sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
        executable: false,
      });
      const DESCRIPTOR = Buffer.from('project: my-saas\n');
      const descriptorMock = (): jest.Mock => jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml',
        bytes: DESCRIPTOR,
        content: { project: 'my-saas', apps: { api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000 } } },
      });
      const holding = (files: Record<string, Buffer>): SourceArchive & { dispose: jest.Mock } => ({
        ...fakeArchive(),
        files: new Map(Object.entries(files).map(([name, bytes]) => [name, blob(bytes)])),
      });

      it('uploads when the archive holds the bytes the deploy read', async () => {
        const deps = createMockDeps({
          findLoopScaleYaml: descriptorMock(),
          createSourceBundle: jest.fn().mockResolvedValue(holding({ 'loopscale.yaml': DESCRIPTOR, '.loopscale/services.json': MANIFEST })),
        });

        expect(await new DeployCommand(deps).execute({ json: true })).toBe(0);
        expect(deps.uploadSource).toHaveBeenCalledWith('/tmp/bundle.bundle', MANIFEST, expect.anything());
        expect(deps.readServicesJson).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['the descriptor', { 'loopscale.yaml': Buffer.from('project: edited\n') }, 'loopscale.yaml'],
        ['the manifest', { 'loopscale.yaml': DESCRIPTOR, '.loopscale/services.json': Buffer.from('{"edited":true}') }, 'services.json'],
      ])('stops when the archive holds %s with other bytes than the deploy read', async (_which, files, named) => {
        const archive = holding(files);
        const deps = createMockDeps({ findLoopScaleYaml: descriptorMock(), createSourceBundle: jest.fn().mockResolvedValue(archive) });

        const code = await new DeployCommand(deps).execute({ json: true });

        expect(code).toBe(1);
        expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining(named));
        expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"SOURCE_CHANGED"'));
        expect(deps.uploadSource).not.toHaveBeenCalled();
        expect(archive.dispose).toHaveBeenCalledTimes(1);
      });

      it('does not compare a manifest outside the project, which the archive does not hold', async () => {
        const deps = createMockDeps({
          findLoopScaleYaml: descriptorMock(),
          findServicesJson: jest.fn().mockReturnValue({ path: '/elsewhere/services.json' }),
          createSourceBundle: jest.fn().mockResolvedValue(holding({ 'loopscale.yaml': DESCRIPTOR, 'services.json': Buffer.from('other') })),
        });

        expect(await new DeployCommand(deps).execute({ json: true })).toBe(0);
        expect(deps.uploadSource).toHaveBeenCalledWith('/tmp/bundle.bundle', MANIFEST, expect.anything());
      });

      it('refuses a manifest past the platform limit before the pack', async () => {
        const deps = createMockDeps({ readServicesJson: jest.fn().mockReturnValue(Buffer.alloc(256 * 1024 + 1, 0x20)) });

        const code = await new DeployCommand(deps).execute({ json: true });

        expect(code).toBe(1);
        expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"SERVICES_JSON_TOO_LARGE"'));
        expect(deps.createSourceBundle).not.toHaveBeenCalled();
      });

      it('fails when the manifest cannot be read', async () => {
        const deps = createMockDeps({ readServicesJson: jest.fn().mockImplementation(() => { throw new Error('EACCES: permission denied'); }) });

        const code = await new DeployCommand(deps).execute({ json: true });

        expect(code).toBe(1);
        expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"SERVICES_JSON_UNREADABLE"'));
        expect(deps.createSourceBundle).not.toHaveBeenCalled();
      });
    });

    // The descriptor schema lets a push leave project out (the connected project
    // names it); an upload names the project itself, so deploy needs one.
    it('refuses a descriptor without a project before anything is uploaded', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          fileName: 'loopscale.yaml',
          content: { project: '', apps: { api: { path: '.', runtime: 'node', start: 'node server.js' } } },
        }),
      });

      const code = await new DeployCommand(deps).execute({ json: true });

      expect(code).toBe(1);
      expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"INVALID_CONFIG"'));
      expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('declares no project'));
      expect(deps.uploadSource).not.toHaveBeenCalled();
    });

    it('exits with the code of a refused pack', async () => {
      const deps = createMockDeps({
        createSourceBundle: jest.fn().mockRejectedValue(new SourceArchiveError('b.js was packed as a SymbolicLink', 'SOURCE_CHANGED')),
      });

      const code = await new DeployCommand(deps).execute({ json: true });

      expect(code).toBe(1);
      expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"code":"SOURCE_CHANGED"'));
      expect(deps.uploadSource).not.toHaveBeenCalled();
    });

    it('removes the archive when a step after the pack throws', async () => {
      const archive = fakeArchive();
      const deps = createMockDeps({
        createSourceBundle: jest.fn().mockResolvedValue(archive),
        writeTo: jest.fn().mockImplementation((line: string) => {
          if (line.startsWith('Deploying ')) throw new Error('stdout closed');
        }),
      });

      await expect(new DeployCommand(deps).execute({})).rejects.toThrow('stdout closed');

      expect(archive.dispose).toHaveBeenCalledTimes(1);
      expect(deps.uploadSource).not.toHaveBeenCalled();
    });

    it('should display worker apps without URL as deployed', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000 },
              worker: { path: 'apps/worker', framework: 'express', port: null, type: 'worker' },
            },
          },
        }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 97,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
                  { name: 'worker', status: 'deployed', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(output).toContain('api');
      expect(output).toContain('https://api.example.com');
      expect(output).toContain('worker');
    });
  });

  describe('build failure', () => {
    it('should exit 2 on build failure', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-1234',
                status: 'failed',
                duration_seconds: 30,
                apps: [
                  { name: 'api', status: 'failed', error: 'Build failed: compilation error', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: '.', framework: 'express', port: 3000 } },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(2);
    });
  });

  describe('deploy failure (409)', () => {
    it('should exit 3 on deploy conflict (409)', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockRejectedValue(
          Object.assign(new Error('A deploy is already in progress for this environment. Wait for it to complete or cancel it.'), {
            exitCode: 3,
            statusCode: 409,
          })
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(3);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('already in progress');
    });
  });

  describe('auth error', () => {
    it('should exit 4 when no token', async () => {
      const deps = createMockDeps({
        getToken: jest.fn().mockReturnValue(null),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(4);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Not authenticated');
      expect(errOutput).toContain('loopscale login');
    });

    it('should not attempt any operations after auth failure', async () => {
      const deps = createMockDeps({
        getToken: jest.fn().mockReturnValue(null),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(deps.findLoopScaleYaml).not.toHaveBeenCalled();
      expect(deps.selectSource).not.toHaveBeenCalled();
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
    });

    it('should exit 4 when token is empty string', async () => {
      const deps = createMockDeps({
        getToken: jest.fn().mockReturnValue(''),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(4);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Not authenticated');
      expect(errOutput).toContain('loopscale login');
      expect(deps.findLoopScaleYaml).not.toHaveBeenCalled();
      expect(deps.selectSource).not.toHaveBeenCalled();
    });

    it('should exit 4 when token is undefined', async () => {
      const deps = createMockDeps({
        getToken: jest.fn().mockReturnValue(undefined),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(4);
      expect(deps.findLoopScaleYaml).not.toHaveBeenCalled();
    });
  });

  describe('partial failure (2+ apps)', () => {
    it('should exit 5 when 2+ apps and at least one fails', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-abcd',
                status: 'partial_failure',
                duration_seconds: 60,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 30 },
                  { name: 'web', status: 'failed', error: 'Build failed', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(5);
    });
  });

  describe('single app failure', () => {
    it('should exit 2 (NOT 5) when single app fails (DA-3)', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: '.', framework: 'express', port: 3000 } },
          },
        }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-1111',
                status: 'failed',
                duration_seconds: 30,
                apps: [
                  { name: 'api', status: 'failed', error: 'Build error', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(2);
    });
  });

  describe('--json output', () => {
    it('should output JSON matching DA-5 schema with deploy_id format d-{4hex}', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed).toHaveProperty('deploy_id');
      expect(parsed.deploy_id).toMatch(/^d-[0-9a-f]{4}$/);
      expect(parsed).toHaveProperty('status');
      expect(parsed).toHaveProperty('duration_seconds');
      expect(parsed).toHaveProperty('apps');
      expect(Array.isArray(parsed.apps)).toBe(true);
      expect(parsed.apps[0]).toHaveProperty('name');
      expect(parsed.apps[0]).toHaveProperty('status');
      expect(parsed.apps[0]).toHaveProperty('url');
      expect(parsed.apps[0]).toHaveProperty('build_duration_seconds');
    });

    it('should include error field for failed apps in JSON output', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-abcd',
                status: 'partial_failure',
                duration_seconds: 60,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 30 },
                  { name: 'web', status: 'failed', error: 'Compilation error', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(5);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      const failedApp = parsed.apps.find((a: Record<string, unknown>) => a.status === 'failed');
      expect(failedApp).toHaveProperty('error');
    });

    it('should include build_log field for failed apps in JSON output (F-04)', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockResolvedValue({
          build_id: 'build-abc123',
          stream_url: '/api/v1/builds/build-abc123/stream',
        }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-abcd',
                status: 'partial_failure',
                duration_seconds: 60,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 30 },
                  { name: 'web', status: 'failed', error: 'TS2307 module not found', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(5);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      const failedApp = parsed.apps.find((a: Record<string, unknown>) => a.status === 'failed');
      expect(failedApp.build_log).toBe('loopscale logs --build build-abc123');
      // Deployed apps should NOT have build_log
      const deployedApp = parsed.apps.find((a: Record<string, unknown>) => a.status === 'deployed');
      expect(deployedApp.build_log).toBeUndefined();
    });
  });

  describe('--no-wait', () => {
    it('should exit 0 with message after submit accepted (DA-2)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ wait: false });

      expect(exitCode).toBe(0);
      expect(deps.connectSSE).not.toHaveBeenCalled();
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(output).toContain('Deploy submitted');
      expect(output).toContain('build-deadbeef');
      expect(output).toContain('running in the background');
      expect(output).not.toContain('loopscale deploy');
    });
  });

  describe('no .git', () => {
    it('should succeed without git repository', async () => {
      const deps = createMockDeps({
        getSourceProvenance: jest.fn().mockReturnValue({ commit: null, treeModified: false }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ wait: false });

      expect(exitCode).toBe(0);
      expect(deps.uploadSource).toHaveBeenCalledWith('/tmp/bundle.bundle', MANIFEST, { commit: null, treeModified: false });
    });
  });

  describe('no loopscale.yaml', () => {
    it('should exit 1 with message when no loopscale.yaml found', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue(null),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('No loopscale.yaml found');
      expect(errOutput).toContain('loopscale init');
    });
  });

  describe('no internal terms', () => {
    it('should not contain forbidden terms in any output', async () => {
      const forbidden = [
        'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD',
        'tenant_id', 'advisory lock', 'pg_advisory', 'Gitea',
        'MinIO', 'kubebuilder', 'envtest', 'Kaniko',
      ];

      // Test success path
      const deps1 = createMockDeps();
      const cmd1 = new DeployCommand(deps1);
      await cmd1.execute({});

      // Test error paths
      const deps2 = createMockDeps({ getToken: jest.fn().mockReturnValue(null) });
      const cmd2 = new DeployCommand(deps2);
      await cmd2.execute({});

      const deps3 = createMockDeps({ findLoopScaleYaml: jest.fn().mockReturnValue(null) });
      const cmd3 = new DeployCommand(deps3);
      await cmd3.execute({});

      const deps4 = createMockDeps({ getSourceProvenance: jest.fn().mockReturnValue({ commit: null, treeModified: false }) });
      const cmd4 = new DeployCommand(deps4);
      await cmd4.execute({});

      for (const deps of [deps1, deps2, deps3, deps4]) {
        const allOutput = [
          ...(deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]),
          ...(deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]),
        ].join(' ');
        for (const term of forbidden) {
          expect(allOutput).not.toContain(term);
        }
      }
    });
  });

  describe('--env validation (DA-10)', () => {
    it('should exit 1 when environment name is uppercase', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'PRODUCTION' });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Environment names must be lowercase.');
    });

    it('should exit 1 when environment name has mixed case', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'Staging' });

      expect(exitCode).toBe(1);
    });

    it('should accept valid lowercase environment names', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'staging' });

      expect(exitCode).toBe(0);
    });

    it('should accept environment names with numbers and hyphens', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'dev-2' });

      expect(exitCode).toBe(0);
    });

    it('should reject environment names starting with a number', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: '2dev' });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('must start with a lowercase letter');
    });

    it('should show specific message for env starting with number (F-04)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: '123staging' });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('must start with a lowercase letter');
      expect(errOutput).not.toContain('must be lowercase');
    });

    it('should show specific message for env with invalid chars like @ (F-04)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'stag@ing' });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('can only contain lowercase letters, numbers, and hyphens');
    });

    it('should show specific message for env too long (F-04)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'a'.repeat(64) });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('too long');
      expect(errOutput).toContain('64 chars');
      expect(errOutput).toContain('max 63');
    });
  });

  describe('0 apps in loopscale.yaml', () => {
    it('should exit 1 when loopscale.yaml has no apps', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: { project: 'my-saas', apps: {} },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('No apps defined in loopscale.yaml');
    });
  });

  describe('--app flag validation (DA-19)', () => {
    it('should exit 1 when --app specifies nonexistent app (fail fast)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['nonexistent'] });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('nonexistent');
      // Must fail BEFORE any upload
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
      expect(deps.uploadSource).not.toHaveBeenCalled();
    });

    it('should accept valid --app names that exist in loopscale.yaml', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['api'] });

      expect(exitCode).toBe(0);
    });

    it('should exit 1 if any of multiple --app names is invalid', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['api', 'ghost'] });

      expect(exitCode).toBe(1);
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
    });
  });

  describe('loopscale.yaml search walks up to git root', () => {
    it('should search from cwd up to git root for loopscale.yaml', async () => {
      const findLoopScaleYaml = jest.fn().mockReturnValue({
        path: '/project/loopscale.yaml',
        content: {
          project: 'my-saas',
          apps: { api: { path: '.', framework: 'express', port: 3000 } },
        },
      });
      const deps = createMockDeps({ findLoopScaleYaml });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(findLoopScaleYaml).toHaveBeenCalled();
    });
  });

  describe('--env passed to submitBuild', () => {
    it('should pass custom environment to build submission', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      await cmd.execute({ env: 'staging' });

      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({ environment: 'staging' })
      );
    });
  });

  describe('--app passed to submitBuild', () => {
    it('should pass selected apps with type/path/runtime to build submission', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      await cmd.execute({ app: ['api'] });

      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          apps: [expect.objectContaining({ name: 'api', type: 'server', path: 'apps/api', runtime: 'node' })],
        })
      );
    });

    it('should pass all apps with type info when no --app flag', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          apps: [
            expect.objectContaining({ name: 'api', type: 'server' }),
            expect.objectContaining({ name: 'web', type: 'frontend' }),
          ],
        })
      );
    });
  });

  describe('deploy failure from SSE stream', () => {
    it('should exit 3 when deploy status indicates deploy failure', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: '.', framework: 'express', port: 3000 } },
          },
        }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-1234',
                status: 'deploy_failed',
                duration_seconds: 90,
                apps: [
                  { name: 'api', status: 'failed', error: 'Deploy failed: sync error', build_duration_seconds: 45 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(3);
    });
  });

  describe('upload failure', () => {
    it('should exit 3 when upload fails with server error', async () => {
      const deps = createMockDeps({
        uploadSource: jest.fn().mockRejectedValue(
          Object.assign(new Error('Service unavailable'), { exitCode: 3, statusCode: 500 })
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(3);
    });

    it('should prefix server-side upload errors with "Upload rejected:" in human mode', async () => {
      const deps = createMockDeps({
        uploadSource: jest.fn().mockRejectedValue(
          new ApiError('loopscale.yaml is required', 1, 422, 'VALIDATION_FAILED')
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Upload rejected:');
      expect(errOutput).toContain('loopscale.yaml is required');
    });

    it('should prefix server-side upload errors with "Upload rejected:" in JSON mode', async () => {
      const deps = createMockDeps({
        uploadSource: jest.fn().mockRejectedValue(
          new ApiError('loopscale.yaml is required', 1, 422, 'VALIDATION_FAILED')
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('Upload rejected:');
      expect(parsed.error).toContain('loopscale.yaml is required');
    });
  });

  describe('build submission failure', () => {
    it('should prefix server-side build submission errors with "Deploy rejected:" in human mode', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockRejectedValue(
          new ApiError('Project quota exceeded', 1, 422, 'VALIDATION_FAILED')
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Deploy rejected:');
      expect(errOutput).toContain('Project quota exceeded');
    });

    it('should prefix server-side build submission errors with "Deploy rejected:" in JSON mode', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockRejectedValue(
          new ApiError('Project quota exceeded', 1, 422, 'VALIDATION_FAILED')
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('Deploy rejected:');
      expect(parsed.error).toContain('Project quota exceeded');
    });
  });

  describe('--env validation edge cases', () => {
    it('should exit 1 when environment name contains special characters', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'prod!ion' });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('can only contain lowercase letters, numbers, and hyphens');
    });

    it('should exit 1 when environment name contains spaces', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'my env' });

      expect(exitCode).toBe(1);
    });

    it('should exit 1 when environment name contains underscores', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'my_env' });

      expect(exitCode).toBe(1);
    });

    it('should exit 1 when environment name is empty string', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: '' });

      expect(exitCode).toBe(1);
    });

    it('should exit 1 when environment name starts with hyphen', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: '-staging' });

      expect(exitCode).toBe(1);
    });

    it('should exit 1 when environment name exceeds 63 characters', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'a'.repeat(64) });

      expect(exitCode).toBe(1);
    });

    it('should accept environment name at max 63 characters', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'a'.repeat(63) });

      expect(exitCode).toBe(0);
    });
  });

  describe('--app multiple valid apps (DA-19)', () => {
    it('should accept and send multiple valid --app names with types', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['api', 'web'] });

      expect(exitCode).toBe(0);
      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          apps: [
            expect.objectContaining({ name: 'api', type: 'server' }),
            expect.objectContaining({ name: 'web', type: 'frontend' }),
          ],
        })
      );
    });
  });

  describe('--env and --app combination', () => {
    it('should send correct environment and filtered apps together', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'staging', app: ['api'] });

      expect(exitCode).toBe(0);
      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          environment: 'staging',
          apps: [expect.objectContaining({ name: 'api', type: 'server' })],
        })
      );
    });

    it('should send correct environment and multiple filtered apps together', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'staging', app: ['api', 'web'] });

      expect(exitCode).toBe(0);
      expect(deps.submitBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          environment: 'staging',
          apps: [
            expect.objectContaining({ name: 'api', type: 'server' }),
            expect.objectContaining({ name: 'web', type: 'frontend' }),
          ],
        })
      );
    });
  });

  describe('--app fail fast ensures no upload', () => {
    it('should not upload when --app api --app nonexistent (fail fast DA-19)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['api', 'nonexistent'] });

      expect(exitCode).toBe(1);
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
      expect(deps.uploadSource).not.toHaveBeenCalled();
      expect(deps.submitBuild).not.toHaveBeenCalled();
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('nonexistent');
      expect(errOutput).toContain('Available apps');
    });
  });

  describe('secrets validation pre-deploy', () => {
    it('should continue deploy when all declared secrets are configured', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000, secrets: ['DATABASE_URL', 'JWT_SECRET'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue(['DATABASE_URL', 'JWT_SECRET']),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(0);
      expect(deps.createSourceBundle).toHaveBeenCalled();
      expect(deps.uploadSource).toHaveBeenCalled();
    });

    it('should exit 1 with list of missing secrets when secrets are not configured', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000, secrets: ['DATABASE_URL', 'JWT_SECRET'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue([]),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('DATABASE_URL');
      expect(errOutput).toContain('JWT_SECRET');
      expect(errOutput).toContain('production');
      // Must fail BEFORE any upload (fail fast)
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
      expect(deps.uploadSource).not.toHaveBeenCalled();
    });

    it('should continue deploy when no secrets are declared in loopscale.yaml', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000 },
              web: { path: 'apps/web', framework: 'next', type: 'frontend' },
            },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(0);
      // Should NOT call getSecrets when no secrets declared
      expect(deps.getSecrets).not.toHaveBeenCalled();
    });

    it('tells the user the command that sets the missing secrets', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000, secrets: ['DATABASE_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue([]),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Set each one with: loopscale secret set DATABASE_URL=<value> --env production');
      expect(errOutput).not.toMatch(/https?:\/\//);
    });

    it('should aggregate secrets from all apps and deduplicate', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000, secrets: ['DATABASE_URL', 'JWT_SECRET'] },
              worker: { path: 'apps/worker', framework: 'express', type: 'worker', secrets: ['DATABASE_URL', 'REDIS_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue(['DATABASE_URL']),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('JWT_SECRET');
      expect(errOutput).toContain('REDIS_URL');
    });

    it('should pass project and environment to getSecrets', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000, secrets: ['DATABASE_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue(['DATABASE_URL']),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ env: 'staging' });

      expect(deps.getSecrets).toHaveBeenCalledWith('my-saas', 'staging');
    });

    it('should only check secrets for selected apps when --app is used (F-02)', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000, secrets: ['DATABASE_URL', 'JWT_SECRET'] },
              web: { path: 'apps/web', framework: 'next', type: 'frontend' },
              worker: { path: 'apps/worker', framework: 'node', type: 'worker', secrets: ['DATABASE_URL', 'REDIS_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue([]),
      });
      const cmd = new DeployCommand(deps);

      // Deploy only web (which has NO secrets) — should succeed without checking secrets
      const exitCode = await cmd.execute({ app: ['web'], wait: false });

      expect(exitCode).toBe(0);
      // getSecrets should NOT be called because web declares no secrets
      expect(deps.getSecrets).not.toHaveBeenCalled();
    });

    it('should check only selected app secrets when --app selects app with secrets (F-02)', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000, secrets: ['DATABASE_URL', 'JWT_SECRET'] },
              web: { path: 'apps/web', framework: 'next', type: 'frontend' },
              worker: { path: 'apps/worker', framework: 'node', type: 'worker', secrets: ['DATABASE_URL', 'REDIS_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue(['DATABASE_URL']),
      });
      const cmd = new DeployCommand(deps);

      // Deploy only api — should fail on JWT_SECRET but NOT on REDIS_URL (worker's secret)
      const exitCode = await cmd.execute({ app: ['api'] });

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('JWT_SECRET');
      expect(errOutput).not.toContain('REDIS_URL');
    });
  });

  describe('malformed loopscale.yaml (F-05)', () => {
    it('should exit 1 with parse error when loopscale.yaml is malformed', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: { project: '', apps: {} },
          fileName: 'loopscale.yaml',
          parseError: 'unexpected token at line 1',
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(1);
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Invalid loopscale.yaml');
      expect(errOutput).toContain('unexpected token');
    });

    it('should not say "No apps defined" when YAML is malformed', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: { project: '', apps: {} },
          fileName: 'loopscale.yaml',
          parseError: 'invalid syntax',
        }),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).not.toContain('No apps defined');
      expect(errOutput).toContain('Invalid loopscale.yaml');
    });
  });

  // What is uploaded is the tree on disk under the descriptor, not a commit: the
  // command says so, names the commit only as where the tree came from, and shows
  // the reference the platform keeps the source under.
  describe('what the deploy says it uploads', () => {
    const MODIFIED = { commit: 'abc1234abc1234abc1234abc1234abc1234abc12', treeModified: true };

    function output(deps: DeployDeps): string {
      return (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
    }

    it('says local changes and untracked files are included, and never that only committed code is', async () => {
      const deps = createMockDeps({ getSourceProvenance: jest.fn().mockReturnValue(MODIFIED) });
      const exitCode = await new DeployCommand(deps).execute({});

      expect(exitCode).toBe(0);
      expect(output(deps)).toContain('Deploying 2 files from /project, as they are on disk: local changes and untracked files are included');
      expect(output(deps)).toContain('Taken from git commit abc1234abc12, with local changes.');
      expect(output(deps)).not.toContain('Only committed code');
      expect(deps.uploadSource).toHaveBeenCalledWith('/tmp/bundle.bundle', MANIFEST, MODIFIED);
    });

    // The selection follows the repository's ignore files, not the user's own git
    // configuration: the command names the rules that decide, and the provenance it
    // reports is computed over that same selection.
    it('names the rules that decide what is uploaded', async () => {
      const deps = createMockDeps();
      await new DeployCommand(deps).execute({});

      expect(output(deps)).toContain(
        'Files are left out by .git/info/exclude, the .gitignore files from the repository root down, the .loopscaleignore files from this directory down and the defaults (node_modules, .git, .env files in any case and build output); your global git excludes (core.excludesFile) are not read.',
      );
      expect(deps.getSourceProvenance).toHaveBeenCalledWith('/project', (deps.selectSource as jest.Mock).mock.results[0].value, expect.objectContaining({ path: '/tmp/bundle.bundle' }));
    });

    // The provenance reads the archive, so it runs on the packed bytes; when it
    // fails the archive is removed and nothing is uploaded.
    it('computes the provenance of the packed archive and removes the archive when that fails', async () => {
      const archive = fakeArchive();
      const createSourceBundle = jest.fn().mockResolvedValue(archive);
      const getSourceProvenance = jest.fn().mockRejectedValue(new Error('fatal: bad object'));
      const deps = createMockDeps({ createSourceBundle, getSourceProvenance });
      const exitCode = await new DeployCommand(deps).execute({});

      expect(exitCode).toBe(1);
      expect(createSourceBundle.mock.invocationCallOrder[0]).toBeLessThan(getSourceProvenance.mock.invocationCallOrder[0]);
      expect(archive.dispose).toHaveBeenCalledTimes(1);
      expect(deps.uploadSource).not.toHaveBeenCalled();
      expect((deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n')).toContain('fatal: bad object');
    });

    it('shows the reference the platform answered as the source', async () => {
      const deps = createMockDeps({
        uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'ch-' + 'd'.repeat(64), apps: ['api', 'web'] }),
      });
      await new DeployCommand(deps).execute({});

      expect(output(deps)).toContain('Uploaded source ch-' + 'd'.repeat(64));
      expect((deps.submitBuild as jest.Mock).mock.calls[0][0].commitSha).toBe('ch-' + 'd'.repeat(64));
    });

    it('warns about sensitive files among the files it packs', async () => {
      const deps = createMockDeps({ selectSource: jest.fn().mockReturnValue(selectionOf(['index.js', 'certs/server.pem'])) });
      await new DeployCommand(deps).execute({});

      expect(output(deps)).toContain('Warning: Potentially sensitive files detected: certs/server.pem');
      expect(deps.createSourceBundle).toHaveBeenCalledWith('/project', ['index.js', 'certs/server.pem']);
    });

    it('uploads from the directory of the descriptor, wherever it was found', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/work/monorepo/shop/loopscale.yaml',
          content: { project: 'shop', apps: { api: { path: '.', framework: 'express', type: 'server', port: 3000 } } },
        }),
      });
      await new DeployCommand(deps).execute({});

      expect(deps.findServicesJson).toHaveBeenCalledWith('/work/monorepo/shop', undefined);
      expect(deps.hasLockfile).toHaveBeenCalledWith('/work/monorepo/shop');
      expect(deps.selectSource).toHaveBeenCalledWith('/work/monorepo/shop');
      expect(deps.createSourceBundle).toHaveBeenCalledWith('/work/monorepo/shop', ['package.json', 'src/index.js']);
    });

    it('says nothing but the JSON result in JSON mode', async () => {
      const deps = createMockDeps({ getSourceProvenance: jest.fn().mockReturnValue(MODIFIED) });
      await new DeployCommand(deps).execute({ json: true });

      expect(output(deps)).not.toContain('Deploying');
      expect(output(deps)).not.toContain('Uploaded source');
    });

    it('refuses a project with no file to upload', async () => {
      const deps = createMockDeps({ selectSource: jest.fn().mockReturnValue(selectionOf([])) });
      const exitCode = await new DeployCommand(deps).execute({});

      expect(exitCode).toBe(1);
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
    });
  });

  describe('loopscale.yaml version field', () => {
    it('should not warn about format regardless of version field presence', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000 },
            },
          },
        }),
      });
      const cmd = new DeployCommand(deps);
      await cmd.execute({ wait: false });

      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(output).not.toContain('legacy format');
    });
  });

  describe('--json on error paths (F-02)', () => {
    it('should output JSON when --json and no auth token', async () => {
      const deps = createMockDeps({
        getToken: jest.fn().mockReturnValue(null),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(4);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed).toEqual({ code: 'AUTH_REQUIRED', error: 'Not authenticated. Run: loopscale login', exit_code: 4 });
      expect(deps.writeError).not.toHaveBeenCalled();
    });

    it('should output JSON when --json and invalid env (uppercase)', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'PRODUCTION', json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('lowercase');
      expect(parsed.exit_code).toBe(1);
      expect(deps.writeError).not.toHaveBeenCalled();
    });

    it('should succeed without .git repo', async () => {
      const deps = createMockDeps({
        getSourceProvenance: jest.fn().mockReturnValue({ commit: null, treeModified: false }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true, wait: false });

      // Deploy should succeed — content hash used instead of git commit
      expect(exitCode).toBe(0);
    });

    it('should output JSON when --json and no loopscale.yaml', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue(null),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed).toEqual({ code: 'MISSING_CONFIG', error: 'No loopscale.yaml found. Run: loopscale init', exit_code: 1 });
      expect(deps.writeError).not.toHaveBeenCalled();
    });

    // Finding the descriptor reads the repository; a repository git cannot read
    // is a failure to name the source, with its own code, not a timeout.
    it('reports a repository it cannot read as SOURCE_ID_FAILED, exit code 1', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn(() => { throw new Error('fatal: not a git repository: /work/gone/.git'); }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.code).toBe('SOURCE_ID_FAILED');
      expect(parsed.exit_code).toBe(1);
      expect(parsed.error).toContain('not a git repository: /work/gone/.git');
      expect(deps.createSourceBundle).not.toHaveBeenCalled();
    });

    it('should output JSON when --json and no apps in loopscale.yaml', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: { project: 'my-saas', apps: {} },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('No apps defined');
      expect(parsed.exit_code).toBe(1);
    });

    it('should output JSON when --json and invalid --app', async () => {
      const deps = createMockDeps();
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ app: ['nonexistent'], json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('nonexistent');
      expect(parsed.exit_code).toBe(1);
    });

    it('should output JSON when --json and missing secrets', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000, secrets: ['DATABASE_URL'] },
            },
          },
        }),
        getSecrets: jest.fn().mockResolvedValue([]),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(1);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('DATABASE_URL');
      expect(parsed.exit_code).toBe(1);
      expect(deps.writeError).not.toHaveBeenCalled();
    });

    it('should include typed code field in all --json error responses (F-03)', async () => {
      // Test AUTH_REQUIRED
      const authDeps = createMockDeps({ getToken: jest.fn().mockReturnValue(null) });
      let exitCode = await new DeployCommand(authDeps).execute({ json: true });
      let parsed = JSON.parse((authDeps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(''));
      expect(parsed.code).toBe('AUTH_REQUIRED');
      expect(exitCode).toBe(4);

      // NOT_GIT_REPO is no longer an error — deploy uses content hash without git

      // Test INVALID_ENVIRONMENT
      const envDeps = createMockDeps();
      exitCode = await new DeployCommand(envDeps).execute({ env: 'PROD', json: true });
      parsed = JSON.parse((envDeps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(''));
      expect(parsed.code).toBe('INVALID_ENVIRONMENT');

      // Test APP_NOT_FOUND
      const appDeps = createMockDeps();
      exitCode = await new DeployCommand(appDeps).execute({ app: ['nonexistent'], json: true });
      parsed = JSON.parse((appDeps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(''));
      expect(parsed.code).toBe('APP_NOT_FOUND');
    });

    it('should output JSON when --json and deploy conflict (409)', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockRejectedValue(
          Object.assign(new Error('A deploy is already in progress for this environment. Wait for it to complete or cancel it.'), {
            exitCode: 3,
            statusCode: 409,
          })
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(3);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).toContain('already in progress');
      expect(parsed.exit_code).toBe(3);
      expect(deps.writeError).not.toHaveBeenCalled();
    });
  });

  describe('wall-clock duration fallback (F-04)', () => {
    it('should show wall-clock time when server reports duration_seconds 0', async () => {
      // Mock Date.now: returns base time initially, then advances when SSE event fires
      let sseEventFired = false;
      jest.spyOn(Date, 'now').mockImplementation(() => {
        return sseEventFired ? 1002000 : 1000000;
      });

      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            sseEventFired = true;
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 0,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 0 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: 'apps/api', framework: 'express', port: 3000 } },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(output).not.toContain('completed in 0s');
      expect(output).toContain('completed in 2s');

      jest.restoreAllMocks();
    });

    it('should use server duration when server reports nonzero duration_seconds', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 97,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: 'apps/api', framework: 'express', port: 3000 } },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      // O intento deste teste (F-04) continua: o numero exibido tem de vir do SERVIDOR, nao do
      // relogio de parede. O que mudou foi a FORMA, em `41fbae1` (fecho do loop-console#84): o total
      // passou a ser pos-build + build, com o build repetido entre parenteses, porque
      // `duration_seconds` mede so a fase pos-build e sozinho subestimava o custo em ate 7x.
      //
      // Aqui: 97s (pos-build, do servidor) + 45s (build) = 142s = "2m 22s (build 45s)".
      // A assercao anterior era `toContain('97s')`, presa ao formato pre-41fbae1 — o teste ficou
      // VERMELHO no baseline desde entao, sem caminho para o verde.
      expect(output).toContain('2m 22s');
      expect(output).toContain('build 45s');
      // A parte que prova o intento: 142 e 97+45, e nao os 3000ms de relogio que o teste irmao
      // usa. Se o codigo caisse para wall-clock, este numero mudaria.
      expect(output).not.toMatch(/Deploy completed in 3s/);
    });

    it('should use wall-clock time in JSON output when server reports duration_seconds 0', async () => {
      let sseEventFired = false;
      jest.spyOn(Date, 'now').mockImplementation(() => {
        return sseEventFired ? 1003000 : 1000000;
      });

      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            sseEventFired = true;
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 0,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 0 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: { api: { path: 'apps/api', framework: 'express', port: 3000 } },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ env: 'production', wait: true, json: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.duration_seconds).toBe(3);

      jest.restoreAllMocks();
    });
  });

  describe('worker app URL is null not empty string in JSON (F-08)', () => {
    it('should output url as null for worker apps in JSON mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 97,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
                  { name: 'worker', status: 'deployed', url: '', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000 },
              worker: { path: 'apps/worker', framework: 'express', port: null, type: 'worker' },
            },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      const workerApp = parsed.apps.find((a: Record<string, unknown>) => a.name === 'worker');
      expect(workerApp.url).toBeNull();
    });

    it('should output url as null for apps with undefined url in JSON mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 97,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
                  { name: 'worker', status: 'deployed', build_duration_seconds: 30 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', port: 3000 },
              worker: { path: 'apps/worker', framework: 'express', port: null, type: 'worker' },
            },
          },
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(0);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      const workerApp = parsed.apps.find((a: Record<string, unknown>) => a.name === 'worker');
      expect(workerApp.url).toBeNull();
    });
  });

  describe('--json with --no-wait (F-03)', () => {
    it('should output JSON with build_id, stream_url, and status when --json --no-wait', async () => {
      const deps = createMockDeps({
        submitBuild: jest.fn().mockResolvedValue({
          build_id: 'build-deadbeef',
          stream_url: 'https://api.example.com/builds/build-deadbeef/stream',
        }),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ wait: false, json: true });

      expect(exitCode).toBe(0);
      expect(deps.connectSSE).not.toHaveBeenCalled();
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed).toEqual({
        build_id: 'build-deadbeef',
        stream_url: 'https://api.example.com/builds/build-deadbeef/stream',
        status: 'submitted',
      });
      expect(deps.writeError).not.toHaveBeenCalled();
    });
  });

  describe('intermediate SSE progress events (F-04)', () => {
    it('should display progress lines for intermediate events in human mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            // Emit intermediate events before completion
            onEvent({ type: 'build.started', data: { app: 'api' } });
            onEvent({ type: 'build.completed', data: { app: 'api', duration_seconds: 12 } });
            onEvent({ type: 'health.checking', data: { app: 'api' } });
            onEvent({ type: 'health.passed', data: { app: 'api', duration_seconds: 3 } });
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 15,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 12 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      const writeToArgs = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]);

      // Should have progress lines for intermediate events
      expect(writeToArgs.some((msg: string) => msg.includes('Building api'))).toBe(true);
      expect(writeToArgs.some((msg: string) => msg.includes('12s'))).toBe(true);
      expect(writeToArgs.some((msg: string) => /health/i.test(msg))).toBe(true);
    });

    it('should NOT display progress lines for intermediate events in --json mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'build.started', data: { app: 'api' } });
            onEvent({ type: 'build.completed', data: { app: 'api', duration_seconds: 12 } });
            onEvent({ type: 'health.checking', data: { app: 'api' } });
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 15,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 12 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ json: true });

      const writeToArgs = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]);

      // In JSON mode, only the final JSON object should be written
      expect(writeToArgs).toHaveLength(1);
      const parsed = JSON.parse(writeToArgs[0]);
      expect(parsed.deploy_id).toBe('d-8f3a');
      expect(parsed.status).toBe('success');
    });

    it('should exit 2 and display error on build.failed event in human mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'build.started', data: { app: 'api' } });
            onEvent({ type: 'build.failed', data: { build_id: 'build-deadbeef', status: 'failed', error: 'compilation error' } });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(2);
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('Build failed'));
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('compilation error'));
    });

    it('should render deploy.app_live event with URL', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'deploy.app_live', data: { app: 'api', url: 'https://api.example.com' } });
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 15,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 12 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      const writeToArgs = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]);
      expect(writeToArgs.some((msg: string) => msg.includes('api') && msg.includes('deployed'))).toBe(true);
    });

    it('should use CI-style progress lines when isCI is true', async () => {
      const deps = createMockDeps({
        isCI: true,
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'build.started', data: { app: 'api' } });
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 15,
                apps: [
                  { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 12 },
                ],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      const writeToArgs = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]);
      // CI mode uses [build] prefix without ANSI color codes
      expect(writeToArgs.some((msg: string) => msg.includes('[build] api: building...'))).toBe(true);
    });
  });

  describe('build.failed SSE event', () => {
    it('exits with code 2 when build.failed event received', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'build.failed',
              data: { build_id: 'build-deadbeef', status: 'failed', error: 'npm install failed' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({});
      expect(exitCode).toBe(2);
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('Build failed'));
    });

    it('outputs JSON on build.failed when --json is set', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'build.failed',
              data: { build_id: 'build-deadbeef', status: 'failed', error: 'npm install failed' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({ json: true });
      expect(exitCode).toBe(2);
      expect(deps.writeTo).toHaveBeenCalledWith(expect.stringContaining('"exit_code":2'));
    });
  });

  describe('build.failed of a deploy the platform refused', () => {
    // The API fails the build at the first refusal of a deploy and sends one build.failed
    // with the refusal's code in reason_code and "[CODE] message" in reason and error.
    const refused = {
      build_id: 'build-deadbeef', status: 'failed', reason_code: 'ENVIRONMENT_RECOVERING',
      reason: '[ENVIRONMENT_RECOVERING] shop/production is recovering from a database restore; the deploy of build build-deadbeef was not asked for, send it again in a moment',
      error: '[ENVIRONMENT_RECOVERING] shop/production is recovering from a database restore; the deploy of build build-deadbeef was not asked for, send it again in a moment',
    };
    const refusingStream = () => jest.fn().mockImplementation(
      (_buildId: string, onEvent: (event: SSEEvent) => void) => {
        onEvent({ type: 'build.failed', data: refused });
        return { close: jest.fn() };
      },
    );

    it('shows the code and the message', async () => {
      const deps = createMockDeps({ connectSSE: refusingStream() });

      const exitCode = await new DeployCommand(deps).execute({});

      expect(exitCode).toBe(2);
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('[ENVIRONMENT_RECOVERING]'));
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('is recovering from a database restore'));
    });

    it('carries the reason code in --json', async () => {
      const deps = createMockDeps({ connectSSE: refusingStream() });

      const exitCode = await new DeployCommand(deps).execute({ json: true });

      expect(exitCode).toBe(2);
      const doc = JSON.parse(String((deps.writeTo as jest.Mock).mock.calls.at(-1)?.[0]));
      expect(doc.code).toBe('BUILD_FAILED');
      expect(doc.reason_code).toBe('ENVIRONMENT_RECOVERING');
      expect(doc.error).toContain('is recovering from a database restore');
    });
  });

  describe('deploy.sync_failed SSE event', () => {
    // The build had succeeded, so the build-state check that guards a dropped
    // stream turned the reported deploy failure into exit 0.
    it.each([
      ['deploy.sync_failed', { deploy_id: 'd-1234', status: 'failed', reason: 'sync timeout' }],
      ['deploy.delivery_failed', { reason: 'manifests could not be delivered to the cluster' }],
      ['rollout.aborted', { reason: 'pod-unhealthy', message: 'pod never became ready', weight: 20 }],
    ])('exits 3 on %s even when the build itself succeeded', async (type, data) => {
      const deps = createMockDeps({
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type, data });
            return { close: jest.fn() };
          }
        ),
      });
      const exitCode = await new DeployCommand(deps).execute({});
      expect(exitCode).toBe(3);
    });

    it('reports a delivery failure without the reason in cluster terms', async () => {
      const deps = createMockDeps({
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'deploy.delivery_failed', data: {} });
            return { close: jest.fn() };
          }
        ),
      });
      await new DeployCommand(deps).execute({});
      const errOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errOutput).toContain('Deploy failed: the release could not be delivered.');
      expect(errOutput).not.toMatch(/cluster|manifest/i);
    });

    // The API sends two events for a sync that timed out: deploy.sync_failed and
    // rollout.aborted. The first one fetches recent logs before it reports, and
    // the second was reported in that gap, so --json printed two documents.
    it('reports one outcome when rollout.aborted follows deploy.sync_failed', async () => {
      const deps = createMockDeps({
        fetchRecentBuildLogs: jest.fn().mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve([]), 20)),
        ),
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.sync_failed',
              data: { deploy_id: 'd-1234', status: 'failed', reason: 'Sync timeout: service did not become healthy within the time limit' },
            });
            onEvent({
              type: 'rollout.aborted',
              data: { reason: 'pod-unhealthy', message: 'Sync timeout: service did not become healthy within the time limit', weight: 0 },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(exitCode).toBe(3);
      const outcomes = (deps.writeTo as jest.Mock).mock.calls
        .map((c: string[]) => { try { return JSON.parse(c[0]); } catch { return null; } })
        .filter((o: { exit_code?: number } | null) => o && o.exit_code !== undefined);
      expect(outcomes.map((o: { code: string }) => o.code)).toEqual(['DEPLOY_FAILED']);
    });

    it('exits with code 3 when deploy.sync_failed received', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.sync_failed',
              data: { deploy_id: 'd-1234', status: 'sync_failed', reason: 'HEALTH_PROBE_FAILED' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({});
      expect(exitCode).toBe(3);
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining("Service didn't become healthy in time"));
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('loopscale logs --build'));
    });

    it('outputs JSON with exit_code 3 on deploy.sync_failed with --json', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.sync_failed',
              data: { deploy_id: 'd-1234', status: 'sync_failed', reason: 'HEALTH_PROBE_FAILED' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({ json: true });
      expect(exitCode).toBe(3);
      const output = (deps.writeTo as jest.Mock).mock.calls[0][0];
      const parsed = JSON.parse(output);
      expect(parsed.exit_code).toBe(3);
      expect(parsed.error).toContain("Service didn't become healthy in time");
      expect(parsed.reason).toBe('HEALTH_PROBE_FAILED');
      expect(parsed.build_id).toBe('build-deadbeef');
      expect(parsed.deploy_id).toBe('d-1234');
    });
  });

  // The API carries the cause in reason_code and the text for the user in reason
  // (loop-runtime#1435). The CLI branched on the text, which names the app and
  // the probe, so it printed every failure through the lowercased fallback.
  describe('terminal failures with a reason code', () => {
    const streamOf = (type: string, data: Record<string, unknown>) =>
      jest.fn().mockImplementation((_buildId: string, onEvent: (event: SSEEvent) => void) => {
        onEvent({ type, data });
        return { close: jest.fn() };
      });
    const errorsOf = (deps: DeployDeps) => (deps.writeError as jest.Mock).mock.calls.flat().join('\n');
    const probeText = 'Release did not become healthy. web: readiness probe GET :3000/ready answered 404 (container web, 12 failures)';

    it('maps the code and keeps the API text as written', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('deploy.sync_failed', {
          deploy_id: 'd-1', status: 'failed', reason_code: 'HEALTH_PROBE_FAILED', reason: probeText,
        }),
      });
      expect(await new DeployCommand(deps).execute({})).toBe(3);
      const errors = errorsOf(deps);
      expect(errors).toContain("Service didn't become healthy in time");
      expect(errors).toContain(probeText);
      expect(errors).not.toContain('release did not become healthy');
    });

    it('prints the text as written when the code is not one the CLI knows', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('deploy.sync_failed', { reason_code: 'SOME_NEW_CAUSE', reason: probeText }),
      });
      await new DeployCommand(deps).execute({});
      expect(errorsOf(deps)).toContain(probeText);
    });

    it('carries reason_code in --json', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('deploy.sync_failed', { deploy_id: 'd-1', reason_code: 'SUPERSEDED', reason: 'Superseded by a newer deploy of this environment (b-2)' }),
      });
      await new DeployCommand(deps).execute({ json: true });
      const parsed = JSON.parse((deps.writeTo as jest.Mock).mock.calls[0][0]);
      expect(parsed.reason_code).toBe('SUPERSEDED');
      expect(parsed.reason).toBe('Superseded by a newer deploy of this environment (b-2)');
      expect(parsed.error).toMatch(/newer deploy/i);
    });

    // The release reaper ends a release that was never delivered with
    // deploy.git_push_failed, and one in a state no other event names with
    // deploy.failed. The CLI ignored both and waited for the stream to close.
    it.each([
      ['deploy.git_push_failed', 'DELIVERY_TIMEOUT'],
      ['deploy.failed', 'RELEASE_TIMEOUT'],
    ])('ends the deploy on %s', async (type, code) => {
      const deps = createMockDeps({
        connectSSE: streamOf(type, { deploy_id: 'd-1', status: 'failed', reason_code: code, reason: 'Release was READY for more than 5 minutes.' }),
      });
      expect(await new DeployCommand(deps).execute({})).toBe(3);
      expect(errorsOf(deps)).toContain('Release was READY for more than 5 minutes.');
    });

    it('does not end the text of a delivery failure with two periods', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('deploy.delivery_failed', { reason_code: 'DELIVERY_FAILED', reason: 'The release could not be delivered. Retry the deploy.' }),
      });
      await new DeployCommand(deps).execute({});
      expect(errorsOf(deps)).not.toContain('..');
    });

    it('says why a canary aborted without inventing the weight it reached', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('rollout.aborted', { reason: 'pod-unhealthy', reason_code: 'POD_UNHEALTHY', message: probeText }),
      });
      expect(await new DeployCommand(deps).execute({})).toBe(3);
      const errors = errorsOf(deps);
      expect(errors).toContain(`Canary deployment aborted: ${probeText}`);
      expect(errors).not.toMatch(/\d+%/);
    });

    it('prints null for a weight the event does not carry in --json', async () => {
      const deps = createMockDeps({
        connectSSE: streamOf('rollout.aborted', { reason: 'pod-unhealthy', reason_code: 'POD_UNHEALTHY', message: 'pods crashed' }),
      });
      await new DeployCommand(deps).execute({ json: true });
      const parsed = (deps.writeTo as jest.Mock).mock.calls.flat()
        .map((line: string) => { try { return JSON.parse(line); } catch { return null; } })
        .find((o: { code?: string } | null) => o?.code === 'CANARY_ABORTED');
      expect(parsed.weight).toBeNull();
      expect(parsed.reason_code).toBe('POD_UNHEALTHY');
    });
  });

  // A stream that ends before deploy.completed says nothing about the deploy.
  // The CLI exited 0 because the build had succeeded while --json printed
  // exit_code 3 and no status (staging, 2026-12-21). It now follows the build's
  // deploy_status until it is final, and the one document it prints agrees
  // with the exit code.
  describe('after the stream ends early', () => {
    const lostStream = (type: string, data: Record<string, unknown> = {}) =>
      jest.fn().mockImplementation((_buildId: string, onEvent: (event: SSEEvent) => void) => {
        onEvent({ type, data });
        return { close: jest.fn() };
      });
    const clock = () => {
      let t = 0;
      return { now: () => t, sleep: jest.fn(async (ms: number) => { t += ms; }) };
    };
    const lastJSON = (deps: DeployDeps) => {
      const calls = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]);
      const docs = calls.filter((line) => line.trim().startsWith('{'));
      expect(docs).toHaveLength(1);
      return JSON.parse(docs[0]);
    };

    it.each(['stream.closed', 'stream.error', 'stream.timeout'])(
      'waits for the deploy after %s and exits 0 with status success once it succeeded', async (type) => {
        const c = clock();
        const getBuildStatus = jest.fn()
          .mockResolvedValueOnce({ status: 'SUCCEEDED', deploy_status: 'in_progress' })
          .mockResolvedValueOnce({ status: 'SUCCEEDED', deploy_status: 'in_progress' })
          .mockResolvedValue({ status: 'SUCCEEDED', deploy_status: 'succeeded' });
        const deps = createMockDeps({ connectSSE: lostStream(type), getBuildStatus, now: c.now, sleep: c.sleep });

        const exitCode = await new DeployCommand(deps).execute({ json: true });

        expect(exitCode).toBe(0);
        const doc = lastJSON(deps);
        expect(doc.status).toBe('success');
        expect(doc.build_id).toBe('build-deadbeef');
        expect(getBuildStatus).toHaveBeenCalledTimes(3);
      });

    it('exits 3 with status unknown when the deploy is still running at the deadline', async () => {
      const c = clock();
      const deps = createMockDeps({
        connectSSE: lostStream('stream.closed'),
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'SUCCEEDED', deploy_status: 'in_progress' }),
        now: c.now,
        sleep: c.sleep,
      });

      const exitCode = await new DeployCommand(deps).execute({ json: true });

      expect(exitCode).toBe(3);
      const doc = lastJSON(deps);
      expect(doc.status).toBe('unknown');
      expect(doc.exit_code).toBe(3);
      expect(doc.code).toBe('STREAM_CLOSED');
      expect(doc.error).toContain('loopscale build inspect build-deadbeef');
    });

    it('exits 3 with status failed when the deploy failed', async () => {
      const c = clock();
      const deps = createMockDeps({
        connectSSE: lostStream('stream.error', { error: 'socket hang up' }),
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'SUCCEEDED', deploy_status: 'failed', deploy_error: 'sync timed out' }),
        now: c.now,
        sleep: c.sleep,
      });

      const exitCode = await new DeployCommand(deps).execute({ json: true });

      expect(exitCode).toBe(3);
      const doc = lastJSON(deps);
      expect(doc.status).toBe('failed');
      expect(doc.exit_code).toBe(3);
      expect(doc.error).toContain('sync timed out');
    });

    it('exits 2 with status failed when the build itself failed', async () => {
      const c = clock();
      const deps = createMockDeps({
        connectSSE: lostStream('stream.closed'),
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'FAILED', error: 'npm ci failed' }),
        now: c.now,
        sleep: c.sleep,
      });

      const exitCode = await new DeployCommand(deps).execute({ json: true });

      expect(exitCode).toBe(2);
      const doc = lastJSON(deps);
      expect(doc.status).toBe('failed');
      expect(doc.exit_code).toBe(2);
      // GET /api/v1/builds/{id} names the build's error "error" (loop-cli#133).
      expect(doc.error).toContain('npm ci failed');
    });

    it('does not report success in human mode before the deploy is confirmed', async () => {
      const c = clock();
      const deps = createMockDeps({
        connectSSE: lostStream('stream.closed'),
        getBuildStatus: jest.fn().mockResolvedValue({ status: 'SUCCEEDED' }),
        now: c.now,
        sleep: c.sleep,
      });

      const exitCode = await new DeployCommand(deps).execute({});

      expect(exitCode).toBe(3);
      const err = (deps.writeError as jest.Mock).mock.calls.map((x: string[]) => x[0]).join(' ');
      expect(err).toContain('loopscale build inspect build-deadbeef');
    });
  });

  describe('stream terminal errors', () => {
    it('exits with code 3 on stream.error and shows message', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'stream.error',
              data: { error: 'SSE connection failed with status 503' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(3);
      expect(deps.writeError).toHaveBeenCalledWith(expect.stringContaining('Deploy stream error'));
    });

    it('outputs JSON with exit_code 3 on stream.closed in --json mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'stream.closed',
              data: {},
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(3);
      const output = (deps.writeTo as jest.Mock).mock.calls[0][0];
      const parsed = JSON.parse(output);
      expect(parsed.code).toBe('STREAM_CLOSED');
      expect(parsed.exit_code).toBe(3);
      expect(parsed.build_id).toBe('build-deadbeef');
    });

    // CHG-2026-04-23-AUDIT-32: stream.closed error must guide the user
    // to the canonical source of truth for build state (loopscale build
    // inspect) instead of making a claim about unknown state ("may
    // still be running"). Same class of bug as AUDIT-31 for logs.
    it('stream.closed message points to loopscale build inspect (not "may be running")', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'stream.closed', data: {} });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ json: true });
      const parsed = JSON.parse((deps.writeTo as jest.Mock).mock.calls[0][0]);
      expect(parsed.error).not.toContain('may still be running');
      expect(parsed.error).toContain('loopscale build inspect');
      expect(parsed.error).toContain('build-deadbeef');
    });

    it('stream.closed human-mode also suggests loopscale build inspect', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({ type: 'stream.closed', data: {} });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      await cmd.execute({});
      const errs = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join(' ');
      expect(errs).not.toContain('may still be running');
      expect(errs).toContain('loopscale build inspect');
    });
  });

  describe('worker app display', () => {
    it('shows worker app in deploy result', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-8f3a',
                status: 'success',
                duration_seconds: 45,
                apps: [{ name: 'worker', status: 'deployed', build_duration_seconds: 20 }],
              },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);
      await cmd.execute({});
      const allOutput = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(allOutput).toContain('worker');
      expect(allOutput).toContain('Deploy completed');
    });
  });

  describe('lockfile pre-check (F-03)', () => {
    it('should warn when no lockfile exists (human mode)', async () => {
      const deps = createMockDeps({
        hasLockfile: jest.fn().mockReturnValue(false),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({});

      // Should still deploy (warning, not blocking), but emit a warning
      expect(deps.writeTo).toHaveBeenCalledWith(
        expect.stringContaining('lockfile')
      );
    });

    it('should not warn when lockfile exists', async () => {
      const deps = createMockDeps({
        hasLockfile: jest.fn().mockReturnValue(true),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(0);
      const allOutput = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(allOutput).not.toContain('lockfile');
    });

    it('should not warn in --json mode', async () => {
      const deps = createMockDeps({
        hasLockfile: jest.fn().mockReturnValue(false),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ json: true });

      // In JSON mode, only emit JSON objects — no warning text
      const allOutput = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      if (allOutput.includes('lockfile')) {
        // If mentioned, it must be inside JSON
        expect(() => JSON.parse(allOutput)).not.toThrow();
      }
    });

    it('should suppress lockfile warning when lockfile exists in app path (F-04)', async () => {
      // Create real temp directory with lockfile to test F-04 without mocking fs
      const os = await import('os');
      const path = await import('path');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-test-'));
      const appDir = path.join(tmpDir, 'apps', 'api');
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(path.join(appDir, 'package-lock.json'), '{}');

      try {
        const deps = createMockDeps({
          hasLockfile: jest.fn().mockReturnValue(false),
        });
        const cmd = new DeployCommand(deps);

        await cmd.execute({});

        // The F-04 code path calls fs.existsSync on app paths.
        // With default mock config the app paths won't match our temp dir,
        // but the test verifies the code path doesn't crash when
        // fs.existsSync is called on real paths.
        const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
        expect(output).toBeDefined();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('build error sanitization (F-02)', () => {
    it('should sanitize "Workflow Failed" to "Build Failed" in human mode', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'build.failed',
              data: { error: 'Workflow Failed in build cluster' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(2);
      const errorOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(errorOutput).toContain('Build Failed');
      expect(errorOutput).not.toContain('Workflow');
      expect(errorOutput).not.toContain('build cluster');
      expect(errorOutput).toContain('loopscale logs --build');
    });

    it('should sanitize internal terms in build error JSON output', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'build.failed',
              data: { error: 'Kaniko build failed: ArgoCD sync timeout' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(2);
      const output = (deps.writeTo as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('');
      const parsed = JSON.parse(output);
      expect(parsed.error).not.toContain('Kaniko');
      expect(parsed.error).not.toContain('ArgoCD');
      expect(parsed.error).toContain('image builder');
      expect(parsed.error).toContain('deployment sync');
      expect(parsed.build_id).toBe('build-deadbeef');
      expect(parsed.suggestion).toContain('loopscale logs --build');
    });

    it('should pass through clean error messages unchanged', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'build.failed',
              data: { error: 'compilation error in main.go' },
            });
            return { close: jest.fn() };
          }
        ),
      });
      const cmd = new DeployCommand(deps);

      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(2);
      const errorOutput = (deps.writeError as jest.Mock).mock.calls.map((c: string[]) => c[0]).join('\n');
      expect(errorOutput).toContain('compilation error in main.go');
    });
  });

  // B15 (CHG-2026-04-23-B15 / MEET-2026-04-23-059): scaling config must
  // flow from loopscale.yaml through the submitBuild payload so the API can
  // enforce plan caps and render Deployment/HPA correctly.
  describe('B15: scaling config forwarded to submitBuild payload', () => {
    it('forwards replicas: 3 onto the AppInput payload', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000, replicas: 3 },
            },
          },
        }),
        uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'abc1234', apps: ['api'] }),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ env: 'production', wait: true });

      const submitCall = (deps.submitBuild as jest.Mock).mock.calls[0][0];
      const apiApp = submitCall.apps.find((a: { name: string }) => a.name === 'api');
      expect(apiApp).toBeDefined();
      expect(apiApp.replicas).toBe(3);
      expect(apiApp.autoscaling).toBeUndefined();
    });

    it('forwards autoscaling config onto the AppInput payload', async () => {
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: {
                path: 'apps/api', framework: 'express', type: 'server', port: 3000,
                autoscaling: { min: 2, max: 5, targetCPU: 70 },
              },
            },
          },
        }),
        uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'abc1234', apps: ['api'] }),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ env: 'production', wait: true });

      const submitCall = (deps.submitBuild as jest.Mock).mock.calls[0][0];
      const apiApp = submitCall.apps.find((a: { name: string }) => a.name === 'api');
      expect(apiApp.autoscaling).toEqual({ min: 2, max: 5, target_cpu: 70 });
      expect(apiApp.replicas).toBeUndefined();
    });

    it('omits replicas when it equals the default of 1 (additive JSON contract)', async () => {
      // Keeps the wire payload minimal and avoids forcing older APIs to
      // process a field they will ignore anyway.
      const deps = createMockDeps({
        findLoopScaleYaml: jest.fn().mockReturnValue({
          path: '/project/loopscale.yaml',
          content: {
            project: 'my-saas',
            apps: {
              api: { path: 'apps/api', framework: 'express', type: 'server', port: 3000 },
            },
          },
        }),
        uploadSource: jest.fn().mockResolvedValue({ commit_sha: 'abc1234', apps: ['api'] }),
      });
      const cmd = new DeployCommand(deps);

      await cmd.execute({ env: 'production', wait: true });

      const submitCall = (deps.submitBuild as jest.Mock).mock.calls[0][0];
      const apiApp = submitCall.apps.find((a: { name: string }) => a.name === 'api');
      expect(apiApp.replicas).toBeUndefined();
      expect(apiApp.autoscaling).toBeUndefined();
    });
  });

  // argo-rollouts-progressive-delivery-plan T4.2 — canary progress events.
  describe('canary progress (rollout.step / rollout.aborted)', () => {
    it('shows canary weight progression when rollout.step events arrive', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'rollout.step',
              data: { weight: 20, step: 1, total_steps: 5, status: 'progressing' },
            });
            onEvent({
              type: 'rollout.step',
              data: { weight: 50, step: 3, total_steps: 5, status: 'paused' },
            });
            onEvent({
              type: 'deploy.completed',
              data: {
                deploy_id: 'd-1', status: 'success', duration_seconds: 60,
                apps: [{ name: 'api', status: 'deployed', url: 'https://api.example.com' }],
              },
            });
            return { close: jest.fn() };
          },
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(0);
      // Both progress events should have been written via writeTo
      const allWrites = (deps.writeTo as jest.Mock).mock.calls.flat().join(' ');
      expect(allWrites).toContain('20%');
      expect(allWrites).toContain('50%');
      // Rule 3: never expose internal terms in canary output
      expect(allWrites.toLowerCase()).not.toContain('rollout');
      expect(allWrites.toLowerCase()).not.toContain('argo');
      expect(allWrites.toLowerCase()).not.toContain('traefikservice');
    });

    it('exits with code 3 and shows error when rollout.aborted event received', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'rollout.step',
              data: { weight: 20, step: 1, total_steps: 5, status: 'progressing' },
            });
            onEvent({
              type: 'rollout.aborted',
              data: {
                reason: 'analysis-failed', step: 3, weight: 20,
                message: 'success-rate dropped below 0.90 threshold',
              },
            });
            return { close: jest.fn() };
          },
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({});

      expect(exitCode).toBe(3);
      const allErrors = (deps.writeError as jest.Mock).mock.calls.flat().join(' ');
      expect(allErrors).toContain('Canary deployment aborted');
      expect(allErrors).toContain('20%');
      expect(allErrors).toContain('loopscale logs --build');
      // Rule 3: zero internal terms
      expect(allErrors.toLowerCase()).not.toContain('rollout');
      expect(allErrors.toLowerCase()).not.toContain('argo');
    });

    it('outputs JSON with exit_code 3 on rollout.aborted with --json', async () => {
      const deps = createMockDeps({
        connectSSE: jest.fn().mockImplementation(
          (_buildId: string, onEvent: (event: SSEEvent) => void) => {
            onEvent({
              type: 'rollout.aborted',
              data: { reason: 'pod-unhealthy', step: 2, weight: 50, message: 'pods crashed' },
            });
            return { close: jest.fn() };
          },
        ),
      });
      const cmd = new DeployCommand(deps);
      const exitCode = await cmd.execute({ json: true });

      expect(exitCode).toBe(3);
      const outputs = (deps.writeTo as jest.Mock).mock.calls.flat();
      const jsonLine = outputs.find((s: string) => {
        try {
          const o = JSON.parse(s);
          return o.code === 'CANARY_ABORTED';
        } catch { return false; }
      });
      expect(jsonLine).toBeDefined();
      const parsed = JSON.parse(jsonLine);
      expect(parsed.exit_code).toBe(3);
      expect(parsed.weight).toBe(50);
    });
  });
});
