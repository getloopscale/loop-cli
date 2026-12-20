// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiError } from '../api/client';
import { classifyNetworkError } from '../output/error-message';

/** How often the CLI asks for the progress of an accepted deletion. */
export const DELETION_POLL_INTERVAL_MS = 2000;

/** How long the CLI waits for an accepted deletion before it leaves it to the server. */
export const DELETION_WAIT_MS = 10 * 60 * 1000;

export interface ProjectDeleteDeps {
  getToken: () => string | null;
  /**
   * Sends the DELETE. Resolves to the 202 ProjectDeletion, to the 200 answer of an older
   * API that deleted synchronously, or to undefined when the API client found the project
   * gone after an earlier attempt lost its answer.
   */
  deleteProject: (name: string, env?: string) => Promise<ProjectDeleteResult>;
  /** Reads a deletion from the status_url the API returned. */
  getDeletion: (statusUrl: string) => Promise<ProjectDeletion>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Base URL of the API, used to print an absolute status URL. */
  apiUrl: string;
  confirm: (message: string) => Promise<boolean>;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
  isCI: boolean;
}

export interface ProjectDeleteOptions {
  env?: string;
  yes?: boolean;
  json?: boolean;
}

/** The synchronous 200 answer of an API older than loop-runtime#1011. */
export interface ProjectDeleteResponse {
  project: string;
  deleted_environments: string[];
  cancelled_builds: number;
}

/** A deletion the API accepted with 202 and runs in the background (loop-runtime#1011). */
export interface ProjectDeletion {
  id: string;
  project: string;
  /** Empty when the whole project is deleted. */
  environment: string;
  state: 'deleting' | 'deleted';
  step: string;
  attempts: number;
  /** Set while a step keeps failing. The server retries it, so this is progress, not failure. */
  last_error: string;
  requested_at: string;
  updated_at: string;
  completed_at: string | null;
  status_url: string;
}

export type ProjectDeleteResult = ProjectDeleteResponse | ProjectDeletion | undefined;

function isDeletion(result: ProjectDeleteResult): result is ProjectDeletion {
  return result !== undefined && typeof (result as ProjectDeletion).status_url === 'string';
}

export class ProjectDeleteCommand {
  private readonly deps: ProjectDeleteDeps;

  constructor(deps: ProjectDeleteDeps) {
    this.deps = deps;
  }

  async execute(name: string, opts: ProjectDeleteOptions = {}): Promise<number> {
    // Auth check
    const token = this.deps.getToken();
    if (!token) {
      return this.exitWithError(opts, 'Not authenticated. Run: loopscale login', 4, 'AUTH_REQUIRED');
    }

    // Name validation
    if (!name || name.trim() === '') {
      return this.exitWithError(opts, 'Project name is required. Usage: loopscale project delete <name>', 1, 'MISSING_ARGUMENT');
    }

    // Confirmation required (unless --yes)
    if (!opts.yes) {
      if (this.deps.isCI) {
        return this.exitWithError(opts, 'Confirmation required. Use --yes in CI mode.', 1, 'CONFIRMATION_REQUIRED');
      }

      const envSuffix = opts.env ? ` from environment "${opts.env}"` : ' from all environments';
      const confirmed = await this.deps.confirm(
        `Delete project "${name}"${envSuffix}? This will cancel active builds and remove deployed resources. [y/N]`
      );
      if (!confirmed) {
        if (opts.json) {
          this.deps.writeTo(JSON.stringify({ status: 'cancelled', project: name }));
        } else {
          this.deps.writeTo('Delete cancelled.');
        }
        return 0;
      }
    }

    // Call API
    let result: ProjectDeleteResult;
    try {
      result = await this.deps.deleteProject(name, opts.env);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.statusCode === 404) {
        return this.reportAlreadyGone(name, opts);
      }
      return this.handleError(err, opts);
    }

    if (result === undefined) {
      return this.reportAlreadyGone(name, opts);
    }
    if (!isDeletion(result)) {
      return this.reportSynchronousDelete(result, opts);
    }
    return this.waitForDeletion(name, result, opts);
  }

  private reportSynchronousDelete(result: ProjectDeleteResponse, opts: ProjectDeleteOptions): number {
    if (opts.json) {
      this.deps.writeTo(JSON.stringify({
        ...result,
        status: 'deleted',
      }));
    } else {
      const envInfo = result.deleted_environments.length > 0
        ? result.deleted_environments.join(', ')
        : 'none';
      this.deps.writeTo(`Deleted project "${result.project}" from environments: ${envInfo}`);
      if (result.cancelled_builds > 0) {
        this.deps.writeTo(`Cancelled ${result.cancelled_builds} active build(s).`);
      }
    }
    return 0;
  }

  private reportAlreadyGone(name: string, opts: ProjectDeleteOptions): number {
    if (opts.json) {
      const payload: Record<string, unknown> = { project: name, status: 'already_deleted' };
      if (opts.env) {
        payload.environment = opts.env;
      }
      this.deps.writeTo(JSON.stringify(payload));
    } else {
      this.deps.writeTo(`${this.target(name, opts.env)} does not exist or was already deleted.`);
    }
    return 0;
  }

  /**
   * Polls the accepted deletion until the server reports it done, for at most
   * DELETION_WAIT_MS. Stopping early does not stop the deletion: the server keeps going.
   */
  private async waitForDeletion(name: string, accepted: ProjectDeletion, opts: ProjectDeleteOptions): Promise<number> {
    const target = this.target(name, opts.env);
    const deadline = this.deps.now() + DELETION_WAIT_MS;
    let deletion = accepted;
    let shownError = '';

    if (!opts.json) {
      this.deps.writeError(`Deleting ${target}...`);
    }

    while (deletion.state !== 'deleted') {
      if (deletion.last_error && deletion.last_error !== shownError) {
        shownError = deletion.last_error;
        this.deps.writeError(
          `Step "${deletion.step}" failed (attempt ${deletion.attempts}): ${deletion.last_error}. The server is retrying it.`,
        );
      }
      if (this.deps.now() >= deadline) {
        return this.reportStillDeleting(name, deletion, opts);
      }
      await this.deps.sleep(DELETION_POLL_INTERVAL_MS);
      try {
        deletion = await this.deps.getDeletion(deletion.status_url);
      } catch (err: unknown) {
        return this.reportStatusUnavailable(name, deletion, err, opts);
      }
    }

    if (opts.json) {
      this.deps.writeTo(JSON.stringify({ ...deletion, status: 'deleted' }));
    } else {
      this.deps.writeTo(`Deleted ${target}.`);
    }
    return 0;
  }

  private reportStillDeleting(name: string, deletion: ProjectDeletion, opts: ProjectDeleteOptions): number {
    const minutes = DELETION_WAIT_MS / 60_000;
    const message =
      `${this.target(name, opts.env)} is still being deleted after ${minutes} minutes. ` +
      `The deletion continues on the server. ${this.howToFollow(name, deletion, opts)}`;
    return this.exitWithPending(opts, message, deletion, 'DELETE_PENDING');
  }

  private reportStatusUnavailable(name: string, deletion: ProjectDeletion, err: unknown, opts: ProjectDeleteOptions): number {
    const reason = err instanceof Error ? err.message : String(err);
    const message =
      `Could not read the progress of the deletion of ${this.target(name, opts.env)}: ${reason}. ` +
      `The deletion continues on the server. ${this.howToFollow(name, deletion, opts)}`;
    return this.exitWithPending(opts, message, deletion, 'DELETE_STATUS_UNAVAILABLE');
  }

  private exitWithPending(opts: ProjectDeleteOptions, message: string, deletion: ProjectDeletion, code: string): number {
    if (opts.json) {
      this.deps.writeTo(JSON.stringify({
        error: message,
        exit_code: 3,
        code,
        id: deletion.id,
        project: deletion.project,
        environment: deletion.environment,
        state: deletion.state,
        step: deletion.step,
        last_error: deletion.last_error,
        status_url: this.absoluteStatusUrl(deletion),
      }));
    } else {
      this.deps.writeError(message);
    }
    return 3;
  }

  private howToFollow(name: string, deletion: ProjectDeletion, opts: ProjectDeleteOptions): string {
    // A repeated DELETE answers with the same deletion, so running the command again resumes the wait.
    const envFlag = opts.env ? ` --env ${opts.env}` : '';
    return (
      `Check it at ${this.absoluteStatusUrl(deletion)}, ` +
      `or run "loopscale project delete ${name}${envFlag} --yes" again to keep waiting for the same deletion.`
    );
  }

  private absoluteStatusUrl(deletion: ProjectDeletion): string {
    try {
      return new URL(deletion.status_url, this.deps.apiUrl).toString();
    } catch {
      return deletion.status_url;
    }
  }

  private target(name: string, env?: string): string {
    return env ? `environment "${env}" of project "${name}"` : `project "${name}"`;
  }

  private handleError(err: unknown, opts: ProjectDeleteOptions): number {
    // CHG-2026-04-23-AUDIT-25: surface API_UNREACHABLE for network errors.
    const net = classifyNetworkError(err);
    if (net.isNetwork) {
      return this.exitWithError(opts, net.message, 3, 'API_UNREACHABLE');
    }
    const apiErr = err as { message?: string; exitCode?: number; code?: string };
    const message = apiErr.message || 'Delete failed. Check project name and try again.';
    const exitCode = apiErr.exitCode || 3;
    const code = apiErr.code || 'DELETE_FAILED';
    return this.exitWithError(opts, message, exitCode, code);
  }

  private exitWithError(opts: ProjectDeleteOptions, message: string, exitCode: number, code?: string): number {
    if (opts.json) {
      this.deps.writeTo(JSON.stringify({ error: message, exit_code: exitCode, code }));
    } else {
      this.deps.writeError(message);
    }
    return exitCode;
  }
}
