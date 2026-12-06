// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../../../src/api/client';
import { TeamCreateCommand, TeamCreateDeps } from '../../../src/commands/team-create';

const created = { id: 'tn-0f3a9c2e7b', slug: 'research', display_name: 'Research', account_id: 'acc_1' };

describe('TeamCreateCommand', () => {
  let output: string[];
  let errors: string[];
  let sent: string[];

  function makeDeps(overrides: Partial<TeamCreateDeps> = {}): TeamCreateDeps {
    return {
      getToken: () => 'test-token',
      createTeam: async (name: string) => {
        sent.push(name);
        return created;
      },
      writeTo: (msg: string) => output.push(msg),
      writeError: (msg: string) => errors.push(msg),
      ...overrides,
    };
  }

  beforeEach(() => {
    output = [];
    errors = [];
    sent = [];
  });

  it('creates the team with the trimmed name and says how to switch to it', async () => {
    const code = await new TeamCreateCommand(makeDeps()).execute('  Research  ');

    expect(code).toBe(0);
    expect(sent).toEqual(['Research']);
    expect(output.join('\n')).toContain('Created team "Research" (research).');
    // team switch takes the tenant id, not the slug (loop-runtime authhttp.SwitchTeam).
    expect(output.join('\n')).toContain('loopscale team switch tn-0f3a9c2e7b');
  });

  it('prints the created team as JSON with --json', async () => {
    const code = await new TeamCreateCommand(makeDeps()).execute('Research', { json: true });

    expect(code).toBe(0);
    expect(JSON.parse(output[0] ?? '')).toEqual({ ok: true, team: created });
  });

  it('refuses a missing name before calling the API', async () => {
    const code = await new TeamCreateCommand(makeDeps()).execute('   ');

    expect(code).toBe(1);
    expect(sent).toEqual([]);
    expect(errors.join('\n')).toContain('Usage: loopscale team create <name>');
  });

  it('refuses a name longer than 64 characters before calling the API', async () => {
    const code = await new TeamCreateCommand(makeDeps()).execute('x'.repeat(65), { json: true });

    expect(code).toBe(1);
    expect(sent).toEqual([]);
    expect(JSON.parse(output[0] ?? '')).toMatchObject({ code: 'INVALID_NAME', exit_code: 1 });
  });

  it('returns 4 when not authenticated', async () => {
    const code = await new TeamCreateCommand(makeDeps({ getToken: () => null })).execute('Research');

    expect(code).toBe(4);
    expect(sent).toEqual([]);
  });

  it('passes the plan limit refusal through, with its limit and upgrade address, and returns 3', async () => {
    const refusal = 'Plan limit reached: Pro allows 3 teams (current: 3). Upgrade your plan at https://app.getloopscale.com/settings/billing to continue.';
    const cmd = new TeamCreateCommand(makeDeps({
      createTeam: async () => { throw new ApiError(refusal, 3, 402, 'PLAN_LIMIT_EXCEEDED'); },
    }));

    const code = await cmd.execute('Research', { json: true });

    expect(code).toBe(3);
    expect(JSON.parse(output[0] ?? '')).toEqual({ error: refusal, exit_code: 3, code: 'PLAN_LIMIT_EXCEEDED' });
  });

  it('says only the owner or an admin of the account can create a team on 403, and returns 3', async () => {
    const cmd = new TeamCreateCommand(makeDeps({
      createTeam: async () => {
        throw new ApiError('Only the owner or an admin of the account can create a team.', 4, 403, 'INSUFFICIENT_ROLE');
      },
    }));

    const code = await cmd.execute('Research');

    expect(code).toBe(3);
    expect(errors.join('\n')).toContain('Only the owner or an admin of the account can create a team.');
  });

  it('returns 4 when the API rejects the token', async () => {
    const cmd = new TeamCreateCommand(makeDeps({
      createTeam: async () => { throw new ApiError('Unauthorized', 4, 401); },
    }));

    expect(await cmd.execute('Research')).toBe(4);
    expect(errors.join('\n')).toContain('loopscale login');
  });

  it('reports an unreachable API with its own code', async () => {
    const cmd = new TeamCreateCommand(makeDeps({
      createTeam: async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }); },
    }));

    const code = await cmd.execute('Research', { json: true });

    expect(code).toBe(1);
    expect(JSON.parse(output[0] ?? '')).toMatchObject({ code: 'API_UNREACHABLE' });
  });
});
