// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ProjectCreateCommand, ProjectCreateDeps } from '../../../src/commands/project-create';

describe('ProjectCreateCommand', () => {
  let output: string[];
  let errors: string[];

  function makeDeps(overrides: Partial<ProjectCreateDeps> = {}): ProjectCreateDeps {
    return {
      getToken: () => 'test-token',
      createProject: async (name: string) => ({
        id: 'p-1',
        name,
        team: 'tn-getloopscale',
        created_at: '2026-03-01T00:00:00Z',
      }),
      writeTo: (msg: string) => output.push(msg),
      writeError: (msg: string) => errors.push(msg),
      ...overrides,
    };
  }

  beforeEach(() => {
    output = [];
    errors = [];
  });

  describe('exit codes', () => {
    it('returns 0 on successful create', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('my-new-api');
      expect(code).toBe(0);
    });

    // A 409 with no code says nothing about the project: the API names an existing project
    // PROJECT_EXISTS, and anything else fails rather than report a project nobody saw.
    it('fails on a 409 without a code', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const deps = makeDeps({
        createProject: async () => { throw new ApiError('State conflict', 3, 409, 'CONFLICT'); },
      });
      const cmd = new ProjectCreateCommand(deps);
      const code = await cmd.execute('my-new-api');
      expect(code).not.toBe(0);
    });

    // Only a project that exists is an idempotent success; any other 409 (an older API's
    // LOCK_TIMEOUT, for one) is a failure (getloopscale/loop-runtime#1441).
    it('fails on a 409 that does not say the project exists', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const deps = makeDeps({
        createProject: async () => { throw new ApiError('lock busy', 3, 409, 'LOCK_TIMEOUT'); },
      });
      const cmd = new ProjectCreateCommand(deps);
      const code = await cmd.execute('my-new-api');
      expect(code).not.toBe(0);
    });

    it('returns 0 on 409 PROJECT_EXISTS', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new ApiError('Project exists', 3, 409, 'PROJECT_EXISTS'); },
      }));
      expect(await cmd.execute('my-new-api')).toBe(0);
    });

    it('exits 3 with the API message when a lock timeout runs out of repeats', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const deps = makeDeps({
        createProject: async () => { throw new ApiError('another deploy of this account is adding a project', 3, 503, 'LOCK_TIMEOUT'); },
      });
      const cmd = new ProjectCreateCommand(deps);
      expect(await cmd.execute('my-new-api')).toBe(3);
    });

    it('returns 4 when not authenticated', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('my-new-api');
      expect(code).toBe(4);
    });

    it('returns 1 when name is missing', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('');
      expect(code).toBe(1);
    });

    it('returns 1 when name starts with a digit', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('1bad-name');
      expect(code).toBe(1);
      expect(errors[0]).toContain('lowercase letter');
    });

    it('returns 1 when name contains uppercase letters', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('MyProject');
      expect(code).toBe(1);
      expect(errors[0]).toContain('lowercase');
    });

    it('returns 1 when name ends with a hyphen', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('my-api-');
      expect(code).toBe(1);
      expect(errors[0]).toContain('hyphen');
    });

    it('returns 1 when name exceeds 63 characters', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('a' + 'b'.repeat(63));
      expect(code).toBe(1);
      expect(errors[0]).toContain('63 characters');
    });

    it('returns 1 when name contains underscores', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('my_project');
      expect(code).toBe(1);
    });

    it('accepts valid RFC 1123 names', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      expect(await cmd.execute('my-api')).toBe(0);
      expect(await cmd.execute('a')).toBe(0);
      expect(await cmd.execute('web123')).toBe(0);
    });

    it('returns INVALID_NAME code in JSON for bad name', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('BAD', { json: true });
      expect(code).toBe(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.code).toBe('INVALID_NAME');
    });

    it('returns 4 on 401 from API', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new ApiError('Unauthorized', 4, 401); },
      }));
      const code = await cmd.execute('my-new-api');
      expect(code).toBe(4);
    });

    it('returns 1 on generic API error', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new Error('connection refused'); },
      }));
      const code = await cmd.execute('my-new-api');
      expect(code).toBe(1);
    });
  });

  describe('human output', () => {
    it('shows success message with project name', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      await cmd.execute('my-new-api');
      expect(output[0]).toBe('Project my-new-api created.');
    });

    it('shows already exists message on 409', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new ApiError('Conflict', 1, 409, 'PROJECT_EXISTS'); },
      }));
      await cmd.execute('my-new-api');
      expect(output[0]).toBe('Project my-new-api already exists.');
    });

    it('shows error message on auth failure', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('my-new-api');
      expect(errors[0]).toContain('Not authenticated');
      expect(errors[0]).toContain('loopscale login');
    });

    it('shows actionable error on API failure', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new Error('timeout'); },
      }));
      await cmd.execute('my-new-api');
      expect(errors[0]).toContain('Try again');
    });
  });

  describe('--json output', () => {
    it('outputs JSON on success with status created', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      const code = await cmd.execute('my-new-api', { json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.name).toBe('my-new-api');
      expect(parsed.status).toBe('created');
      expect(parsed.team).toBe('tn-getloopscale');
    });

    it('outputs JSON on 409 with status already_exists', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new ProjectCreateCommand(makeDeps({
        createProject: async () => { throw new ApiError('Conflict', 1, 409, 'PROJECT_EXISTS'); },
      }));
      const code = await cmd.execute('my-new-api', { json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.name).toBe('my-new-api');
      expect(parsed.status).toBe('already_exists');
    });

    it('outputs JSON on error', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('my-new-api', { json: true });
      expect(code).toBe(4);
      const parsed = JSON.parse(output[0]);
      expect(parsed.error).toBeDefined();
      expect(parsed.exit_code).toBe(4);
      expect(parsed.code).toBe('AUTH_REQUIRED');
    });
  });

  describe('no internal terms', () => {
    const FORBIDDEN_TERMS = [
      'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD', 'tenant_id',
      'advisory lock', 'pg_advisory', 'Gitea', 'MinIO', 'kubebuilder',
      'envtest', 'Kaniko',
    ];

    it('success output contains no internal terms', async () => {
      const cmd = new ProjectCreateCommand(makeDeps());
      await cmd.execute('my-new-api');
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });

    it('error output contains no internal terms', async () => {
      const cmd = new ProjectCreateCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('my-new-api');
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });
  });
});
