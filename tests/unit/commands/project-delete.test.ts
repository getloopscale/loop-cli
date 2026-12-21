// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../../../src/api/client';
import {
  DELETION_POLL_INTERVAL_MS,
  DELETION_WAIT_MS,
  ProjectDeleteCommand,
  ProjectDeleteDeps,
  ProjectDeletion,
} from '../../../src/commands/project-delete';

describe('ProjectDeleteCommand', () => {
  let output: string[];
  let errors: string[];

  function makeDeps(overrides: Partial<ProjectDeleteDeps> = {}): ProjectDeleteDeps {
    return {
      getToken: () => 'test-token',
      deleteProject: async () => ({
        project: 'my-app',
        deleted_environments: ['production'],
        cancelled_builds: 0,
      }),
      getDeletion: async () => {
        throw new Error('getDeletion not expected in this test');
      },
      sleep: async () => undefined,
      now: () => 0,
      apiUrl: 'https://api.example.test',
      confirm: async () => true,
      writeTo: (msg: string) => output.push(msg),
      writeError: (msg: string) => errors.push(msg),
      isCI: false,
      ...overrides,
    };
  }

  beforeEach(() => {
    output = [];
    errors = [];
  });

  describe('exit codes', () => {
    it('returns 0 on successful delete', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps());
      const code = await cmd.execute('my-app', { yes: true });
      expect(code).toBe(0);
    });

    it('returns 4 when not authenticated', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('my-app', { yes: true });
      expect(code).toBe(4);
    });

    it('returns 1 when name is missing', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps());
      const code = await cmd.execute('', { yes: true });
      expect(code).toBe(1);
    });

    it('returns 1 in CI without --yes', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({ isCI: true }));
      const code = await cmd.execute('my-app', {});
      expect(code).toBe(1);
    });

    it('returns 3 on API failure', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => {
          throw { message: 'Service unavailable', exitCode: 3, code: 'SERVICE_UNAVAILABLE' };
        },
      }));
      const code = await cmd.execute('my-app', { yes: true });
      expect(code).toBe(3);
    });

    it('returns 4 on auth error from API', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => {
          throw { message: 'Not authenticated', exitCode: 4, code: 'AUTH_REQUIRED' };
        },
      }));
      const code = await cmd.execute('my-app', { yes: true });
      expect(code).toBe(4);
    });
  });

  describe('--json output', () => {
    it('outputs JSON on success', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => ({
          project: 'my-app',
          deleted_environments: ['production', 'staging'],
          cancelled_builds: 2,
        }),
      }));
      const code = await cmd.execute('my-app', { yes: true, json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.project).toBe('my-app');
      expect(parsed.deleted_environments).toEqual(['production', 'staging']);
      expect(parsed.cancelled_builds).toBe(2);
      expect(parsed.status).toBe('deleted');
    });

    it('outputs JSON on error', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute('my-app', { yes: true, json: true });
      expect(code).toBe(4);
      const parsed = JSON.parse(output[0]);
      expect(parsed.error).toBeDefined();
      expect(parsed.exit_code).toBe(4);
      expect(parsed.code).toBe('AUTH_REQUIRED');
    });

    it('outputs JSON when cancelled', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        confirm: async () => false,
      }));
      const code = await cmd.execute('my-app', { json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.status).toBe('cancelled');
      expect(parsed.project).toBe('my-app');
    });
  });

  describe('confirmation', () => {
    it('cancels when user declines', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        confirm: async () => false,
      }));
      const code = await cmd.execute('my-app', {});
      expect(code).toBe(0);
      expect(output[0]).toContain('cancelled');
    });

    it('skips confirmation with --yes', async () => {
      let confirmCalled = false;
      const cmd = new ProjectDeleteCommand(makeDeps({
        confirm: async () => { confirmCalled = true; return true; },
      }));
      const code = await cmd.execute('my-app', { yes: true });
      expect(code).toBe(0);
      expect(confirmCalled).toBe(false);
    });

    it('includes environment name in confirmation prompt when --env is set', async () => {
      let promptMessage = '';
      const cmd = new ProjectDeleteCommand(makeDeps({
        confirm: async (msg: string) => { promptMessage = msg; return false; },
      }));
      await cmd.execute('my-app', { env: 'staging' });
      expect(promptMessage).toContain('staging');
    });
  });

  describe('human output', () => {
    it('shows deleted environments on success', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => ({
          project: 'my-app',
          deleted_environments: ['production', 'staging'],
          cancelled_builds: 0,
        }),
      }));
      await cmd.execute('my-app', { yes: true });
      expect(output[0]).toContain('production, staging');
    });

    it('shows cancelled builds count when > 0', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => ({
          project: 'my-app',
          deleted_environments: ['production'],
          cancelled_builds: 3,
        }),
      }));
      await cmd.execute('my-app', { yes: true });
      expect(output[1]).toContain('3');
      expect(output[1]).toContain('active build');
    });

    it('shows "none" when no environments deleted', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => ({
          project: 'my-app',
          deleted_environments: [],
          cancelled_builds: 0,
        }),
      }));
      await cmd.execute('my-app', { yes: true });
      expect(output[0]).toContain('none');
    });

    it('shows error message on auth failure', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('my-app', { yes: true });
      expect(errors[0]).toContain('Not authenticated');
      expect(errors[0]).toContain('loopscale login');
    });
  });

  describe('no internal terms', () => {
    const FORBIDDEN_TERMS = [
      'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD', 'tenant_id',
      'advisory lock', 'pg_advisory', 'Gitea', 'MinIO', 'kubebuilder',
      'envtest', 'Kaniko',
    ];

    it('success output contains no internal terms', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps());
      await cmd.execute('my-app', { yes: true });
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });

    it('error output contains no internal terms', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({ getToken: () => null }));
      await cmd.execute('my-app', { yes: true });
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });
  });

  describe('--env flag', () => {
    it('passes environment to API', async () => {
      let calledEnv: string | undefined;
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async (_name: string, env?: string) => {
          calledEnv = env;
          return { project: 'my-app', deleted_environments: ['staging'], cancelled_builds: 0 };
        },
      }));
      await cmd.execute('my-app', { yes: true, env: 'staging' });
      expect(calledEnv).toBe('staging');
    });

    it('does not pass environment when --env is not set', async () => {
      let calledEnv: string | undefined = 'should-be-undefined';
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async (_name: string, env?: string) => {
          calledEnv = env;
          return { project: 'my-app', deleted_environments: ['production'], cancelled_builds: 0 };
        },
      }));
      await cmd.execute('my-app', { yes: true });
      expect(calledEnv).toBeUndefined();
    });
  });

  describe('asynchronous deletion (202 Accepted)', () => {
    function deletion(overrides: Partial<ProjectDeletion> = {}): ProjectDeletion {
      return {
        id: 'del-1',
        project: 'my-app',
        environment: '',
        state: 'deleting',
        step: 'environments',
        attempts: 0,
        last_error: '',
        requested_at: '2026-12-20T10:00:00Z',
        updated_at: '2026-12-20T10:00:00Z',
        completed_at: null,
        status_url: '/api/v1/project-deletions/del-1',
        ...overrides,
      };
    }

    /** A fake clock that moves forward only when the command sleeps. */
    function clock() {
      let t = 0;
      const sleeps: number[] = [];
      return {
        sleeps,
        now: () => t,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          t += ms;
        },
      };
    }

    it('polls the status URL every 2 seconds until the deletion is done', async () => {
      const c = clock();
      const polled: string[] = [];
      const answers = [deletion(), deletion({ state: 'deleted', completed_at: '2026-12-20T10:00:04Z' })];
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion(),
        getDeletion: async (url: string) => {
          polled.push(url);
          return answers.shift()!;
        },
        sleep: c.sleep,
        now: c.now,
      }));

      const code = await cmd.execute('my-app', { yes: true });

      expect(code).toBe(0);
      expect(polled).toEqual(['/api/v1/project-deletions/del-1', '/api/v1/project-deletions/del-1']);
      expect(c.sleeps).toEqual([DELETION_POLL_INTERVAL_MS, DELETION_POLL_INTERVAL_MS]);
      expect(DELETION_POLL_INTERVAL_MS).toBe(2000);
      expect(output.join('\n')).toContain('Deleted project "my-app"');
    });

    it('reports a failing step as progress while the server keeps retrying', async () => {
      const c = clock();
      const answers = [
        deletion({ attempts: 2, last_error: 'storage bucket is still in use' }),
        deletion({ attempts: 2, last_error: 'storage bucket is still in use' }),
        deletion({ state: 'deleted', attempts: 3, completed_at: '2026-12-20T10:00:08Z' }),
      ];
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion(),
        getDeletion: async () => answers.shift()!,
        sleep: c.sleep,
        now: c.now,
      }));

      const code = await cmd.execute('my-app', { yes: true });

      expect(code).toBe(0);
      const progress = errors.filter((e) => e.includes('storage bucket is still in use'));
      expect(progress).toHaveLength(1);
      expect(progress[0]).toMatch(/retrying/i);
      expect(output.join('\n')).toContain('Deleted project "my-app"');
    });

    it('prints JSON for a finished asynchronous deletion', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion(),
        getDeletion: async () => deletion({ state: 'deleted', completed_at: '2026-12-20T10:00:02Z' }),
      }));

      const code = await cmd.execute('my-app', { yes: true, json: true });

      expect(code).toBe(0);
      expect(output).toHaveLength(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.status).toBe('deleted');
      expect(parsed.project).toBe('my-app');
      expect(parsed.id).toBe('del-1');
      expect(parsed.state).toBe('deleted');
    });

    it('names the environment when only one environment is deleted', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion({ environment: 'staging' }),
        getDeletion: async () => deletion({ environment: 'staging', state: 'deleted' }),
      }));

      const code = await cmd.execute('my-app', { yes: true, env: 'staging' });

      expect(code).toBe(0);
      expect(output.join('\n')).toContain('environment "staging"');
    });

    it('stops waiting after 10 minutes and says how to follow the deletion', async () => {
      const c = clock();
      let polls = 0;
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion(),
        getDeletion: async () => {
          polls++;
          return deletion();
        },
        sleep: c.sleep,
        now: c.now,
      }));

      const code = await cmd.execute('my-app', { yes: true });

      expect(DELETION_WAIT_MS).toBe(10 * 60 * 1000);
      expect(code).toBe(3);
      expect(c.now()).toBeLessThanOrEqual(DELETION_WAIT_MS + DELETION_POLL_INTERVAL_MS);
      expect(polls).toBeGreaterThan(0);
      const message = errors.join('\n');
      expect(message).toContain('continues on the server');
      expect(message).toContain('https://api.example.test/api/v1/project-deletions/del-1');
      expect(message).toContain('loopscale project delete my-app --yes');
    });

    it('reports the pending deletion as JSON when it stops waiting', async () => {
      const c = clock();
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => deletion(),
        getDeletion: async () => deletion(),
        sleep: c.sleep,
        now: c.now,
      }));

      const code = await cmd.execute('my-app', { yes: true, json: true });

      expect(code).toBe(3);
      const parsed = JSON.parse(output[output.length - 1]);
      expect(parsed.code).toBe('DELETE_PENDING');
      expect(parsed.exit_code).toBe(3);
      expect(parsed.id).toBe('del-1');
      expect(parsed.status_url).toBe('https://api.example.test/api/v1/project-deletions/del-1');
    });

    it('treats a 404 as a project that is already gone', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => {
          throw new ApiError('Project not found', 1, 404, 'PROJECT_NOT_FOUND');
        },
      }));

      const code = await cmd.execute('my-app', { yes: true });

      expect(code).toBe(0);
      expect(errors).toEqual([]);
      expect(output.join('\n')).toMatch(/already deleted/i);
    });

    it('treats a DELETE the client resolved as gone after a lost answer as done', async () => {
      const cmd = new ProjectDeleteCommand(makeDeps({
        deleteProject: async () => undefined,
      }));

      const code = await cmd.execute('my-app', { yes: true, json: true });

      expect(code).toBe(0);
      expect(JSON.parse(output[0]).status).toBe('already_deleted');
    });

    it('keeps the synchronous 200 answer of an older API as done without polling', async () => {
      let polled = false;
      const cmd = new ProjectDeleteCommand(makeDeps({
        getDeletion: async () => {
          polled = true;
          return deletion();
        },
      }));

      const code = await cmd.execute('my-app', { yes: true });

      expect(code).toBe(0);
      expect(polled).toBe(false);
      expect(output[0]).toContain('Deleted project "my-app" from environments: production');
    });
  });
});
