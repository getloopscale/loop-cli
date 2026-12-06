// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../api/client';
import { EXIT_CODES } from '../lib/exit-codes';
import { classifyNetworkError, formatErrorMessage } from '../output/error-message';

/** The team the console returns from POST /v1/account/teams. */
export interface CreatedTeam {
  id: string;
  slug: string;
  display_name: string;
  account_id: string;
}

export interface TeamCreateDeps {
  getToken: () => string | null;
  createTeam: (name: string) => Promise<CreatedTeam>;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
}

export interface TeamCreateOptions {
  json?: boolean;
}

/** The console refuses a longer name (loop-console internal/routes/account_teams.go). */
const MAX_TEAM_NAME_LENGTH = 64;

const USAGE = 'Usage: loopscale team create <name>';

/**
 * TeamCreateCommand creates a team under the caller's Account through the
 * console (POST /v1/account/teams). Only the owner or an admin of the Account
 * may create one, and the Account's plan caps how many teams it holds.
 *
 * Does NOT require loopscale.yaml.
 *
 * Exit codes:
 *   0 — team created
 *   1 — usage error (missing or too long name), or the API is unreachable
 *   3 — refused (plan limit, or the caller is not an owner or admin of the Account)
 *   4 — auth error
 */
export class TeamCreateCommand {
  private readonly deps: TeamCreateDeps;

  constructor(deps: TeamCreateDeps) {
    this.deps = deps;
  }

  async execute(rawName: string, opts: TeamCreateOptions = {}): Promise<number> {
    if (!this.deps.getToken()) {
      return this.exitWithError(opts, 'Not authenticated. Run: loopscale login', EXIT_CODES.AUTH_ERROR, 'AUTH_REQUIRED');
    }

    const name = (rawName ?? '').trim();
    if (name === '') {
      return this.exitWithError(opts, `Team name is required. ${USAGE}`, EXIT_CODES.USAGE, 'MISSING_ARGUMENT');
    }
    if ([...name].length > MAX_TEAM_NAME_LENGTH) {
      return this.exitWithError(
        opts,
        `Team name is too long: ${MAX_TEAM_NAME_LENGTH} characters at most. ${USAGE}`,
        EXIT_CODES.USAGE,
        'INVALID_NAME',
      );
    }

    let team: CreatedTeam;
    try {
      team = await this.deps.createTeam(name);
    } catch (err) {
      return this.handleError(opts, err);
    }

    if (opts.json) {
      this.deps.writeTo(JSON.stringify({ ok: true, team }));
    } else {
      this.deps.writeTo(`Created team "${team.display_name}" (${team.slug}).`);
      this.deps.writeTo(`Switch to it with: loopscale team switch ${team.slug}`);
    }
    return EXIT_CODES.SUCCESS;
  }

  private exitWithError(opts: TeamCreateOptions, message: string, exitCode: number, code?: string): number {
    if (opts.json) {
      const payload: Record<string, unknown> = { error: message, exit_code: exitCode };
      if (code) {
        payload.code = code;
      }
      this.deps.writeTo(JSON.stringify(payload));
    } else {
      this.deps.writeError(message);
    }
    return exitCode;
  }

  private handleError(opts: TeamCreateOptions, err: unknown): number {
    if (err instanceof ApiError) {
      if (err.statusCode === 401) {
        return this.exitWithError(opts, 'Authentication failed. Run: loopscale login', EXIT_CODES.AUTH_ERROR, 'AUTH_REQUIRED');
      }
      // The client already words the plan refusal with its limit and the upgrade address.
      if (err.statusCode === 402 || err.statusCode === 403) {
        return this.exitWithError(opts, err.message, EXIT_CODES.DEPLOY_FAILED, err.code);
      }
      if (err.statusCode === 400) {
        return this.exitWithError(opts, err.message, EXIT_CODES.USAGE, err.code ?? 'INVALID_REQUEST');
      }
      return this.exitWithError(opts, formatErrorMessage('Failed to create the team', err.message, 'Try again'), EXIT_CODES.DEPLOY_FAILED, err.code);
    }
    const net = classifyNetworkError(err);
    if (net.isNetwork) {
      return this.exitWithError(opts, net.message, EXIT_CODES.USAGE, 'API_UNREACHABLE');
    }
    const detail = err instanceof Error ? err.message : String(err);
    return this.exitWithError(opts, formatErrorMessage('Failed to create the team', detail, 'Try again'), EXIT_CODES.USAGE, 'UNEXPECTED_ERROR');
  }
}
