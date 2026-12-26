// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { EnvListCommand, EnvListDeps, EnvListPage, environmentsPath } from '../../../src/commands/env-list';

describe('EnvListCommand', () => {
  let output: string[];
  let errors: string[];

  function makeDeps(overrides: Partial<EnvListDeps> = {}): EnvListDeps {
    return {
      getToken: () => 'test-token',
      listEnvironments: async () => ({
        environments: [
          { name: 'production', status: 'active' },
          { name: 'staging', status: 'active' },
        ],
        total: 2,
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
    it('returns 0 on successful list', async () => {
      const cmd = new EnvListCommand(makeDeps());
      const code = await cmd.execute();
      expect(code).toBe(0);
    });

    it('returns 0 when no environments found', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => ({ environments: [] }),
      }));
      const code = await cmd.execute();
      expect(code).toBe(0);
    });

    it('returns 4 when not authenticated', async () => {
      const cmd = new EnvListCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute();
      expect(code).toBe(4);
    });

    it('returns 1 on API failure', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => { throw new Error('connection refused'); },
      }));
      const code = await cmd.execute();
      expect(code).toBe(1);
    });

    it('returns 4 on 401 from API', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => { throw new ApiError('Unauthorized', 4, 401); },
      }));
      const code = await cmd.execute();
      expect(code).toBe(4);
    });
  });

  describe('human output', () => {
    it('shows environment list with names and statuses', async () => {
      const cmd = new EnvListCommand(makeDeps());
      await cmd.execute();
      const allOutput = output.join('\n');
      expect(allOutput).toContain('Environments:');
      expect(allOutput).toContain('production');
      expect(allOutput).toContain('staging');
      expect(allOutput).toContain('active');
      expect(allOutput).toContain('2 environments');
    });

    it('shows singular "environment" for single result', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => ({
          environments: [{ name: 'staging', status: 'active' }],
        }),
      }));
      await cmd.execute();
      const allOutput = output.join('\n');
      expect(allOutput).toContain('1 environment');
      expect(allOutput).not.toContain('1 environments');
    });

    it('shows "No environments found." when empty', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => ({ environments: [] }),
      }));
      await cmd.execute();
      expect(output[0]).toBe('No environments found.');
    });

    it('shows error message on auth failure', async () => {
      const cmd = new EnvListCommand(makeDeps({ getToken: () => null }));
      await cmd.execute();
      expect(errors[0]).toContain('Not authenticated');
      expect(errors[0]).toContain('loopscale login');
    });
  });

  describe('--json output', () => {
    it('outputs JSON with environments array and total', async () => {
      const cmd = new EnvListCommand(makeDeps());
      const code = await cmd.execute({ json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.environments).toHaveLength(2);
      expect(parsed.total).toBe(2);
      expect(parsed.environments[0].name).toBe('production');
      expect(parsed.environments[1].name).toBe('staging');
    });

    it('outputs JSON on error', async () => {
      const cmd = new EnvListCommand(makeDeps({ getToken: () => null }));
      const code = await cmd.execute({ json: true });
      expect(code).toBe(4);
      const parsed = JSON.parse(output[0]);
      expect(parsed.error).toBeDefined();
      expect(parsed.exit_code).toBe(4);
      expect(parsed.code).toBe('AUTH_REQUIRED');
    });

    it('outputs JSON with empty array when no environments', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => ({ environments: [] }),
      }));
      const code = await cmd.execute({ json: true });
      expect(code).toBe(0);
      const parsed = JSON.parse(output[0]);
      expect(parsed.environments).toEqual([]);
      expect(parsed.total).toBe(0);
    });
  });

  describe('pagination', () => {
    // A fake API holding `count` environments that serves them in pages, as
    // loop-runtime does: `total` is the unpaginated count.
    function pagedApi(count: number, opts: { total?: number; sendTotal?: boolean } = {}) {
      const all = Array.from({ length: count }, (_, i) => ({ name: `env-${i}`, status: 'active' }));
      const calls: EnvListPage[] = [];
      const listEnvironments = async (page: EnvListPage) => {
        calls.push(page);
        const environments = all.slice(page.offset, page.offset + page.limit);
        return opts.sendTotal === false ? { environments } : { environments, total: opts.total ?? count };
      };
      return { calls, listEnvironments };
    }

    it('fetches every page when the API has more than one', async () => {
      const api = pagedApi(150);
      const cmd = new EnvListCommand(makeDeps({ listEnvironments: api.listEnvironments }));
      const code = await cmd.execute();
      expect(code).toBe(0);
      expect(api.calls).toEqual([{ limit: 100, offset: 0 }, { limit: 100, offset: 100 }]);
      const allOutput = output.join('\n');
      expect(allOutput).toContain('env-0 ');
      expect(allOutput).toContain('env-149');
      expect(allOutput).toContain('150 environments');
      expect(allOutput).not.toContain('Showing');
    });

    it('--json lists every page and reports the API total', async () => {
      const api = pagedApi(150);
      const cmd = new EnvListCommand(makeDeps({ listEnvironments: api.listEnvironments }));
      const code = await cmd.execute({ json: true });
      expect(code).toBe(0);
      expect(output).toHaveLength(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.environments).toHaveLength(150);
      expect(parsed.total).toBe(150);
    });

    it('--json total is the API total, not the number of rows received', async () => {
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async () => ({ environments: [{ name: 'production', status: 'active' }], total: 7 }),
      }));
      await cmd.execute({ json: true });
      expect(JSON.parse(output[0]).total).toBe(7);
    });

    it('stops on an empty page and says how many of the total it shows', async () => {
      const api = pagedApi(120, { total: 130 });
      const cmd = new EnvListCommand(makeDeps({ listEnvironments: api.listEnvironments }));
      const code = await cmd.execute();
      expect(code).toBe(0);
      expect(api.calls).toHaveLength(3);
      expect(output.join('\n')).toContain('Showing 120 of 130 environments');
    });

    it('works with an API that sends no total', async () => {
      const api = pagedApi(3, { sendTotal: false });
      const cmd = new EnvListCommand(makeDeps({ listEnvironments: api.listEnvironments }));
      await cmd.execute({ json: true });
      expect(api.calls).toHaveLength(1);
      const parsed = JSON.parse(output[0]);
      expect(parsed.environments).toHaveLength(3);
      expect(parsed.total).toBe(3);
    });

    it('keeps reading full pages from an API that sends no total', async () => {
      const api = pagedApi(200, { sendTotal: false });
      const cmd = new EnvListCommand(makeDeps({ listEnvironments: api.listEnvironments }));
      await cmd.execute({ json: true });
      expect(api.calls.map((c) => c.offset)).toEqual([0, 100, 200]);
      expect(JSON.parse(output[0]).total).toBe(200);
    });

    it('returns 4 when a later page is refused as unauthorized', async () => {
      const { ApiError } = await import('../../../src/api/client');
      const api = pagedApi(150);
      const cmd = new EnvListCommand(makeDeps({
        listEnvironments: async (page) => {
          if (page.offset > 0) throw new ApiError('Unauthorized', 4, 401);
          return api.listEnvironments(page);
        },
      }));
      const code = await cmd.execute({ json: true });
      expect(code).toBe(4);
      expect(output).toHaveLength(1);
      expect(JSON.parse(output[0]).code).toBe('AUTH_REQUIRED');
    });

    it('builds the environments path with limit, offset and project', () => {
      expect(environmentsPath(undefined, 100, 0)).toBe('/api/v1/environments?limit=100&offset=0');
      expect(environmentsPath('my app&x', 100, 200)).toBe('/api/v1/environments?project=my+app%26x&limit=100&offset=200');
    });
  });

  describe('no internal terms', () => {
    const FORBIDDEN_TERMS = [
      'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD', 'tenant_id',
      'advisory lock', 'pg_advisory', 'Gitea', 'MinIO', 'kubebuilder',
      'envtest', 'Kaniko', 'namespace',
    ];

    it('success output contains no internal terms', async () => {
      const cmd = new EnvListCommand(makeDeps());
      await cmd.execute();
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });

    it('error output contains no internal terms', async () => {
      const cmd = new EnvListCommand(makeDeps({ getToken: () => null }));
      await cmd.execute();
      const allOutput = [...output, ...errors].join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(allOutput).not.toContain(term);
      }
    });
  });
});
