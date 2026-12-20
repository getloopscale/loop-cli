// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { EnvDeleteCommand, EnvDeleteDeps } from '../../../src/commands/env-delete';
import type { ProjectDeletion } from '../../../src/commands/project-delete';

describe('EnvDeleteCommand', () => {
  let output: string[];
  let errors: string[];

  function makeDeps(overrides: Partial<EnvDeleteDeps> = {}): EnvDeleteDeps {
    return {
      getToken: () => 'test-token',
      deleteEnvironment: async (_name: string, _project: string) => undefined,
      getDeletion: async () => {
        throw new Error('no deletion to read');
      },
      sleep: async () => {},
      now: () => 0,
      apiUrl: 'https://api.example.test',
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
    it('returns 0 on successful delete', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('staging', { confirm: 'staging' });
      expect(code).toBe(0);
    });

    it('returns 4 when not authenticated', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('staging', { confirm: 'staging' });
      expect(code).toBe(4);
    });

    it('returns 1 when name is missing', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('', { confirm: '' });
      expect(code).toBe(1);
    });

    it('returns 1 when trying to delete production', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('production', { confirm: 'production' });
      expect(code).toBe(1);
    });

    it('returns 1 when --confirm is not provided', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('staging');
      expect(code).toBe(1);
    });

    it('returns 1 when --confirm does not match name', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('staging', { confirm: 'wrong' });
      expect(code).toBe(1);
    });

    // CHG-2026-04-23-AUDIT-11: --yes is UX-consistent with other destructive
    // ops (project delete, preview delete, domain remove, secret delete).
    it('returns 0 when --yes is provided (no --confirm needed)', async () => {
      let called = false;
      const cmd = new EnvDeleteCommand(makeDeps({
        deleteEnvironment: async (_name: string, _project: string) => { called = true; },
      }));
      const code = await cmd.execute('staging', { yes: true });
      expect(code).toBe(0);
      expect(called).toBe(true);
    });

    it('still refuses to delete production even with --yes', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('production', { yes: true });
      expect(code).toBe(1);
    });

    it('returns 3 on delete failure', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({
        deleteEnvironment: async (_name: string, _project: string) => { throw new Error('server error'); },
      }));
      const code = await cmd.execute('staging', { confirm: 'staging' });
      expect(code).toBe(3);
    });

    it('returns 4 on 401 from API', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new EnvDeleteCommand(makeDeps({
        deleteEnvironment: async (_name: string, _project: string) => { throw new ApiError('Unauthorized', 4, 401); },
      }));
      const code = await cmd.execute('staging', { confirm: 'staging' });
      expect(code).toBe(4);
    });

    it('returns 1 on 404 from API', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new EnvDeleteCommand(makeDeps({
        deleteEnvironment: async (_name: string, _project: string) => { throw new ApiError('Not found', 1, 404, 'NOT_FOUND'); },
      }));
      const code = await cmd.execute('staging', { confirm: 'staging' });
      expect(code).toBe(1);
    });
  });

  describe('production guard', () => {
    it('refuses to delete production with clear message', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      await cmd.execute('production', { confirm: 'production' });
      expect(errors[0]).toContain('Cannot delete the production environment');
    });

    it('refuses production even without confirm flag', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('production');
      expect(code).toBe(1);
      expect(errors[0]).toContain('Cannot delete the production environment');
    });
  });

  describe('confirmation', () => {
    it('requires --confirm flag', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      await cmd.execute('staging');
      expect(errors[0]).toContain('Confirmation required');
      expect(errors[0]).toContain('--confirm staging');
    });

    it('requires --confirm to match the environment name', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      await cmd.execute('staging', { confirm: 'other' });
      expect(errors[0]).toContain('does not match');
    });
  });

  describe('human output', () => {
    it('shows success message with deployment removal note', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      await cmd.execute('staging', { confirm: 'staging' });
      expect(output[0]).toBe('Environment staging deleted. All deployments in staging have been removed.');
    });

    it('shows error message on auth failure', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('staging', { confirm: 'staging' });
      expect(errors[0]).toContain('Not authenticated');
      expect(errors[0]).toContain('loopscale login');
    });

    it('shows actionable error on delete failure', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({
        deleteEnvironment: async (_name: string, _project: string) => { throw new Error('timeout'); },
      }));
      await cmd.execute('staging', { confirm: 'staging' });
      expect(errors[0]).toContain('Try again');
    });
  });

  describe('--json output', () => {
    it('outputs JSON on success', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('staging', { confirm: 'staging', json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.name).toBe('staging');
      expect(parsed.status).toBe('deleted');
    });

    it('outputs JSON on production guard error', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('production', { confirm: 'production', json: true });
      expect(code).toBe(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.code).toBe('PRODUCTION_PROTECTED');
    });

    it('outputs JSON on confirmation mismatch', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      const code = await cmd.execute('staging', { confirm: 'wrong', json: true });
      expect(code).toBe(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.code).toBe('CONFIRMATION_MISMATCH');
    });

    it('outputs JSON on auth error', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('staging', { confirm: 'staging', json: true });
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
      'envtest', 'Kaniko', 'namespace',
    ];

    it('success output contains no internal terms', async () => {
      const cmd = new EnvDeleteCommand(makeDeps());
      await cmd.execute('staging', { confirm: 'staging' });
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });

    it('error output contains no internal terms', async () => {
      const cmd = new EnvDeleteCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('staging', { confirm: 'staging' });
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });
  });
});

// =============================================================================
// M2 v1.2 — T6.1 expanded --project flag on env delete
// Plan: 2026-06-07-runtime-envs-per-project-m2 v1.2 (LIVE catch 2026-06-08)
// =============================================================================

describe('M2 v1.2 T6.1 expanded — --project flag on env delete', () => {
  let output: string[];
  let errors: string[];

  const writeTo = (msg: string) => output.push(msg);
  const writeError = (msg: string) => errors.push(msg);

  const makeDeps = (over?: Partial<EnvDeleteDeps>): EnvDeleteDeps => ({
    getToken: () => 'tok',
    deleteEnvironment: async (_name: string, _project: string) => undefined,
    getDeletion: async () => {
      throw new Error('no deletion to read');
    },
    sleep: async () => {},
    now: () => 0,
    apiUrl: 'https://api.example.test',
    writeTo,
    writeError,
    ...over,
  });

  beforeEach(() => {
    output = [];
    errors = [];
  });

  it('passes --project to deleteEnvironment closure verbatim (M2)', async () => {
    let capturedName: string | null = null;
    let capturedProject: string | null = null;
    const cmd = new EnvDeleteCommand(makeDeps({
      deleteEnvironment: async (name: string, project: string) => {
        capturedName = name;
        capturedProject = project;
      },
    }));
    const code = await cmd.execute('staging', { yes: true, project: 'web' });
    expect(code).toBe(0);
    expect(capturedName).toBe('staging');
    expect(capturedProject).toBe('web');
  });

  it('omits project (passes empty string) when --project flag absent — legacy path', async () => {
    let capturedProject: string | null = null;
    const cmd = new EnvDeleteCommand(makeDeps({
      deleteEnvironment: async (_name: string, project: string) => {
        capturedProject = project;
      },
    }));
    const code = await cmd.execute('staging', { yes: true });
    expect(code).toBe(0);
    expect(capturedProject).toBe('');
  });

  it('JSON output includes project field when --project set (M2)', async () => {
    const cmd = new EnvDeleteCommand(makeDeps());
    const code = await cmd.execute('staging', { yes: true, json: true, project: 'web' });
    expect(code).toBe(0);
    const parsed = JSON.parse(output[0]);
    expect(parsed).toMatchObject({ name: 'staging', project: 'web', status: 'deleted' });
  });

  it('JSON output omits project field when --project absent (back-compat)', async () => {
    const cmd = new EnvDeleteCommand(makeDeps());
    const code = await cmd.execute('staging', { yes: true, json: true });
    expect(code).toBe(0);
    const parsed = JSON.parse(output[0]);
    expect(parsed).toMatchObject({ name: 'staging', status: 'deleted' });
    expect(parsed.project).toBeUndefined();
  });

  it('whitespace-only --project normalized to empty (defensive)', async () => {
    let capturedProject: string | null = null;
    const cmd = new EnvDeleteCommand(makeDeps({
      deleteEnvironment: async (_name: string, project: string) => {
        capturedProject = project;
      },
    }));
    const code = await cmd.execute('staging', { yes: true, project: '   ' });
    expect(code).toBe(0);
    expect(capturedProject).toBe('');
  });
});

// loop-runtime#1031: the API records an environment delete and answers 202 with the deletion.
// The command follows its status_url until it is deleted, as `project delete` does.
describe('EnvDeleteCommand with an accepted deletion', () => {
  const accepted: ProjectDeletion = {
    id: 'del-1',
    project: 'web',
    environment: 'staging',
    state: 'deleting',
    step: 'stop_deploys',
    attempts: 0,
    last_error: '',
    requested_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    completed_at: null,
    status_url: '/api/v1/project-deletions/del-1',
  };

  function deps(reads: ProjectDeletion[], clock = { t: 0 }) {
    const out: string[] = [];
    const err: string[] = [];
    const read: string[] = [];
    const d: EnvDeleteDeps = {
      getToken: () => 'test-token',
      deleteEnvironment: async () => accepted,
      getDeletion: async (url: string) => {
        read.push(url);
        return reads.shift() ?? { ...accepted };
      },
      sleep: async (ms: number) => {
        clock.t += ms;
      },
      now: () => clock.t,
      apiUrl: 'https://api.example.test',
      writeTo: (m: string) => out.push(m),
      writeError: (m: string) => err.push(m),
    };
    return { d, out, err, read };
  }

  it('waits until the deletion is deleted, then reports it', async () => {
    const { d, out, read } = deps([{ ...accepted, step: 'gitops_paths' }, { ...accepted, state: 'deleted' }]);

    const code = await new EnvDeleteCommand(d).execute('staging', { yes: true, project: 'web' });

    expect(code).toBe(0);
    expect(read).toEqual([accepted.status_url, accepted.status_url]);
    expect(out.join('\n')).toContain('Environment staging deleted in project web');
  });

  it('keeps the --json shape and adds the deletion id', async () => {
    const { d, out } = deps([{ ...accepted, state: 'deleted' }]);

    const code = await new EnvDeleteCommand(d).execute('staging', { yes: true, project: 'web', json: true });

    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ name: 'staging', project: 'web', status: 'deleted', deletion_id: 'del-1' });
  });

  it('exits 3 with the status URL when the deletion is still running after the wait', async () => {
    const { d, err } = deps([]);

    const code = await new EnvDeleteCommand(d).execute('staging', { yes: true, project: 'web' });

    expect(code).toBe(3);
    expect(err.join('\n')).toContain('https://api.example.test/api/v1/project-deletions/del-1');
    expect(err.join('\n')).toContain('continues on the server');
  });
});
