// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../api/client';

import { formatErrorMessage } from '../output/error-message';

import { DELETION_WAIT_MS, absoluteStatusUrl, followDeletion, isProjectDeletion } from './deletion-follow';
import type { ProjectDeletion } from './project-delete';

export interface EnvDeleteDeps {
  getToken: () => string | null;
  // M2 v1.2 T6.1 expanded (LIVE catch 2026-06-08): the closure carries
  // `project` so DELETE /api/v1/environments/{name}?project=<slug>
  // filters by the (name, project) tuple. Empty project preserves the
  // legacy production-only lookup (ADR D2 backward compat).
  //
  // Resolves to the 202 deletion of loop-runtime#1031, or to the 200 answer of an older API
  // that deleted in the request, which the command does not read.
  deleteEnvironment: (name: string, project: string) => Promise<unknown>;
  /** Reads a deletion from the status_url the API returned. */
  getDeletion: (statusUrl: string) => Promise<ProjectDeletion>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Base URL of the API, used to print an absolute status URL. */
  apiUrl: string;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
}

export interface EnvDeleteOptions {
  /** Legacy safety flag: must repeat the env name ("type the name" pattern). */
  confirm?: string;
  /**
   * CHG-2026-04-23-AUDIT-11: UX consistency with the other destructive ops
   * (project/preview/domain/secret delete). Skips confirmation prompt and
   * bypasses the --confirm requirement. Production guard still applies.
   */
  yes?: boolean;
  json?: boolean;
  /**
   * M2 v1.2 T6.1 expanded (2026-06-08): symmetric `--project` flag with
   * `loopscale env create`. Required for non-legacy envs (every env created
   * post-M2 lives at an explicit (project, env) tuple); the legacy
   * production env still resolves without it.
   *
   * LIVE catch 2026-06-08: `loopscale env delete staging` (no flag) returned
   * 404 ENV_NOT_FOUND because the CLI sent DELETE without ?project=,
   * so the backend's tuple lookup failed. This flag closes that gap.
   */
  project?: string;
}

/**
 * EnvDeleteCommand deletes an environment.
 *
 * Requires --confirm <name> for safety. Refuses to delete "production".
 *
 * Exit codes:
 *   0 — success
 *   1 — usage error (no confirm, production guard, mismatch)
 *   3 — delete failed
 *   4 — auth error
 */
export class EnvDeleteCommand {
  private readonly deps: EnvDeleteDeps;

  constructor(deps: EnvDeleteDeps) {
    this.deps = deps;
  }

  async execute(name: string, opts: EnvDeleteOptions = {}): Promise<number> {
    // 1. Auth check
    if (!this.deps.getToken()) {
      return this.exitWithError(opts, 'Not authenticated. Run: loopscale login', 4, 'AUTH_REQUIRED');
    }

    // 2. Name required
    if (!name || name.trim() === '') {
      return this.exitWithError(opts, 'Environment name is required. Usage: loopscale env delete <name> --confirm <name>', 1, 'MISSING_ARGUMENT');
    }

    // 3. Production guard — NEVER deletable
    if (name === 'production') {
      return this.exitWithError(
        opts,
        'Cannot delete the production environment. This is a safety constraint that cannot be overridden.',
        1,
        'PRODUCTION_PROTECTED',
      );
    }

    // 4. Confirmation required — either --yes (UX consistency with peers)
    // or --confirm <name> (safer "type the name" pattern).
    if (!opts.yes && !opts.confirm) {
      return this.exitWithError(
        opts,
        `Confirmation required. Run: loopscale env delete ${name} --yes   (or --confirm ${name} for extra safety)`,
        1,
        'CONFIRMATION_REQUIRED',
      );
    }

    // 5. If --confirm is provided, it must match the name (safety check preserved).
    if (opts.confirm && opts.confirm !== name) {
      return this.exitWithError(
        opts,
        `Confirmation name "${opts.confirm}" does not match "${name}". Run: loopscale env delete ${name} --confirm ${name}`,
        1,
        'CONFIRMATION_MISMATCH',
      );
    }

    // 6. Call API. M2 v1.2: propagate `project` so the backend filters
    // by (name, project) tuple. Empty string preserves the legacy
    // production-only lookup (ADR D2). Whitespace-only is normalized
    // to empty (defensive — same convention as env-create).
    const project = (opts.project ?? '').trim();
    try {
      const result = await this.deps.deleteEnvironment(name, project);
      let deletion: ProjectDeletion | undefined;
      if (isProjectDeletion(result)) {
        // The API answered 202: follow the deletion until the environment is gone.
        if (!opts.json) this.deps.writeError(`Deleting environment ${name}...`);
        const outcome = await followDeletion(
          {
            getDeletion: this.deps.getDeletion,
            sleep: this.deps.sleep,
            now: this.deps.now,
            onRetry: (d) =>
              this.deps.writeError(`Step "${d.step}" failed (attempt ${d.attempts}): ${d.last_error}. The server is retrying it.`),
          },
          result,
        );
        if (outcome.kind !== 'deleted') {
          return this.reportPending(opts, name, project, outcome.deletion, outcome.kind === 'status_unavailable' ? outcome.error : undefined);
        }
        deletion = outcome.deletion;
      }

      if (opts.json) {
        const payload: Record<string, unknown> = { name, status: 'deleted' };
        if (deletion) {
          payload.deletion_id = deletion.id;
        }
        if (project) {
          payload.project = project;
        }
        this.deps.writeTo(JSON.stringify(payload));
      } else {
        const where = project ? ` in project ${project}` : '';
        this.deps.writeTo(`Environment ${name} deleted${where}. All deployments in ${name} have been removed.`);
      }
      return 0;
    } catch (err) {
      return this.handleError(opts, err, name);
    }
  }

  /**
   * The deletion was accepted and is still running when the CLI stops waiting (exit 3). The
   * server keeps going, and running the command again answers the same deletion.
   */
  private reportPending(opts: EnvDeleteOptions, name: string, project: string, deletion: ProjectDeletion, readError?: unknown): number {
    const statusUrl = absoluteStatusUrl(deletion, this.deps.apiUrl);
    const projectFlag = project ? ` --project ${project}` : '';
    const why = readError === undefined
      ? `is still being deleted after ${DELETION_WAIT_MS / 60_000} minutes`
      : `is being deleted, and its progress could not be read: ${readError instanceof Error ? readError.message : String(readError)}`;
    const message =
      `Environment ${name} ${why}. The deletion continues on the server. ` +
      `Check it at ${statusUrl}, or run "loopscale env delete ${name}${projectFlag} --yes" again to keep waiting.`;
    if (opts.json) {
      this.deps.writeTo(JSON.stringify({
        error: message,
        exit_code: 3,
        code: readError === undefined ? 'DELETE_PENDING' : 'DELETE_STATUS_UNAVAILABLE',
        deletion_id: deletion.id,
        state: deletion.state,
        last_error: deletion.last_error,
        status_url: statusUrl,
      }));
    } else {
      this.deps.writeError(message);
    }
    return 3;
  }

  private exitWithError(opts: EnvDeleteOptions, message: string, exitCode: number, code?: string): number {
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

  private handleError(opts: EnvDeleteOptions, err: unknown, name: string): number {
    if (err instanceof ApiError) {
      if (err.exitCode === 4 || err.statusCode === 401) {
        return this.exitWithError(opts, 'Authentication failed. Run: loopscale login', 4, 'AUTH_REQUIRED');
      }
      if (err.statusCode === 404) {
        return this.exitWithError(opts, `Environment "${name}" not found.`, 1, 'ENV_NOT_FOUND');
      }
      return this.exitWithError(opts, formatErrorMessage('Failed to delete environment', err.message, 'Try again'), 3, err.code);
    }
    if (err instanceof Error) {
      return this.exitWithError(opts, formatErrorMessage('Failed to delete environment', err.message, 'Try again'), 3, 'DELETE_FAILED');
    }
    return this.exitWithError(opts, 'Failed to delete environment. Try again later.', 3, 'DELETE_FAILED');
  }
}
