// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../api/client';
import { classifyNetworkError } from '../output/error-message';

import { formatErrorMessage } from '../output/error-message';
interface EnvItem {
  name: string;
  status: string;
}

export interface EnvListResponse {
  environments: EnvItem[];
  /** Count of every environment, across all pages. Older APIs leave it out. */
  total?: number;
}

export interface EnvListPage {
  limit: number;
  offset: number;
}

/** The largest page the API serves (loop-runtime pagination max). */
export const ENV_LIST_PAGE_SIZE = 100;

/** environmentsPath builds the URL of one page of environments. */
export function environmentsPath(project: string | undefined, limit: number, offset: number): string {
  const params = new URLSearchParams();
  if (project) {
    params.set('project', project);
  }
  params.set('limit', String(limit));
  params.set('offset', String(offset));
  return `/api/v1/environments?${params.toString()}`;
}

export interface EnvListDeps {
  getToken: () => string | null;
  listEnvironments: (page: EnvListPage) => Promise<EnvListResponse>;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
}

export interface EnvListOptions {
  json?: boolean;
}

/**
 * EnvListCommand lists all environments for the current team.
 *
 * Does NOT require loopscale.yaml.
 *
 * Exit codes:
 *   0 — success (including empty list)
 *   1 — usage error (API error)
 *   4 — auth error
 */
export class EnvListCommand {
  private readonly deps: EnvListDeps;

  constructor(deps: EnvListDeps) {
    this.deps = deps;
  }

  async execute(opts: EnvListOptions = {}): Promise<number> {
    // 1. Auth check
    if (!this.deps.getToken()) {
      return this.exitWithError(opts, 'Not authenticated. Run: loopscale login', 4, 'AUTH_REQUIRED');
    }

    // 2. Call API, one page at a time, until every environment is read
    const environments: EnvItem[] = [];
    let total: number | undefined;
    try {
      for (;;) {
        const page = await this.deps.listEnvironments({ limit: ENV_LIST_PAGE_SIZE, offset: environments.length });
        const rows = page.environments ?? [];
        environments.push(...rows);
        if (typeof page.total === 'number') {
          total = page.total;
        }
        if (rows.length === 0) break;
        if (total !== undefined ? environments.length >= total : rows.length < ENV_LIST_PAGE_SIZE) break;
      }
    } catch (err) {
      return this.handleError(opts, err);
    }
    const count = total ?? environments.length;

    // 3. Display result
    if (opts.json) {
      this.deps.writeTo(JSON.stringify({ environments, total: count }));
      return 0;
    }

    if (environments.length === 0) {
      this.deps.writeTo('No environments found.');
      return 0;
    }

    this.deps.writeTo('Environments:');
    this.deps.writeTo('');
    this.deps.writeTo(`  ${pad('NAME', 14)}STATUS`);
    for (const env of environments) {
      this.deps.writeTo(`  ${pad(env.name, 14)}${env.status}`);
    }
    this.deps.writeTo('');
    if (environments.length < count) {
      this.deps.writeTo(`Showing ${environments.length} of ${count} environments`);
    } else {
      this.deps.writeTo(`${count} environment${count !== 1 ? 's' : ''}`);
    }

    return 0;
  }

  private exitWithError(opts: EnvListOptions, message: string, exitCode: number, code?: string): number {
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

  private handleError(opts: EnvListOptions, err: unknown): number {
    if (err instanceof ApiError) {
      if (err.exitCode === 4 || err.statusCode === 401) {
        return this.exitWithError(opts, 'Authentication failed. Run: loopscale login', 4, 'AUTH_REQUIRED');
      }
      return this.exitWithError(opts, formatErrorMessage('Failed to list environments', err.message, 'Try again'), 1, err.code);
    }
    // CHG-2026-04-23-AUDIT-25: surface API_UNREACHABLE for network errors.
    const net = classifyNetworkError(err);
    if (net.isNetwork) {
      return this.exitWithError(opts, net.message, 1, 'API_UNREACHABLE');
    }
    if (err instanceof Error) {
      return this.exitWithError(opts, formatErrorMessage('Failed to list environments', err.message, 'Try again'), 1, 'UNEXPECTED_ERROR');
    }
    return this.exitWithError(opts, 'Failed to list environments. Try again later.', 1, 'UNEXPECTED_ERROR');
  }
}

function pad(str: string, len: number): string {
  return str.length >= len ? str + ' ' : str + ' '.repeat(len - str.length);
}
