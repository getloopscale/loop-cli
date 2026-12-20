// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiClient } from '../api/client';
import { DELETION_WAIT_MS, ProjectDeleteCommand, ProjectDeleteResult, ProjectDeletion } from '../commands/project-delete';
import { ProjectListCommand } from '../commands/project-list';
import { ProjectInspectCommand } from '../commands/project-inspect';
import { ProjectCreateCommand } from '../commands/project-create';
import { API_REQUEST_TIMEOUT_MS } from '../config/constants';
import { promptConfirm } from '../output/prompt-confirm';
import { CommandDeps } from './types';

export function registerProjectCommands(deps: CommandDeps): void {
  const { program, configStore, isCI, writeTo, writeError, getGlobalOpts, handleUnauthorized, withTimeout } = deps;

  const projectCmd = program
    .command('project')
    .description('Manage projects');

  projectCmd
    .command('delete <name>')
    .description('Delete a project and its deployed resources')
    .option('--env <name>', 'Delete from specific environment only')
    .option('--yes', 'Skip confirmation prompt (required in CI)')
    .action(async (name: string, cmdOpts: { env?: string; yes?: boolean }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const deleteCmd = new ProjectDeleteCommand({
        getToken: () => configStore.getToken(),
        deleteProject: async (projectName: string, env?: string) => {
          const path = env
            ? `/api/v1/projects/${encodeURIComponent(projectName)}/environments/${encodeURIComponent(env)}`
            : `/api/v1/projects/${encodeURIComponent(projectName)}`;
          return apiClient.del<ProjectDeleteResult>(path);
        },
        // The status URL comes from the API (loop-runtime#1011), so the CLI follows it as given.
        getDeletion: (statusUrl: string) => apiClient.get<ProjectDeletion>(statusUrl),
        sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        apiUrl: deps.apiUrl,
        // CHG-2026-04-23-AUDIT-9: shared promptConfirm with non-TTY safety.
        confirm: (message: string) => promptConfirm(message + ' '),
        writeTo,
        writeError,
        isCI,
      });

      const exitCode = await withTimeout(
        deleteCmd.execute(name, { env: cmdOpts.env, yes: cmdOpts.yes, json: globalOpts.json }),
        // The command bounds its own wait for an accepted deletion; this covers the DELETE,
        // that wait and the last status read.
        DELETION_WAIT_MS + 2 * API_REQUEST_TIMEOUT_MS + 10_000,
        'Delete timed out. The deletion may continue on the server: run the same command again to check it.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'DELETE_TIMEOUT', error: err.message, exit_code: 3 }));
        } else {
          writeError(err.message);
        }
        return 3;
      });
      process.exitCode = exitCode;
    });

  projectCmd
    .command('list')
    .description('List all projects for the current team')
    .action(async () => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new ProjectListCommand({
        getToken: () => configStore.getToken(),
        listProjects: async () => {
          return apiClient.get<{ projects: Array<{ id: string; name: string; team: string; created_at: string }> }>('/api/v1/projects');
        },
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Project list timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'PROJECT_LIST_TIMEOUT', error: err.message, exit_code: 1 }));
        } else {
          writeError(err.message);
        }
        return 1;
      });
    });

  projectCmd
    .command('inspect <name>')
    .description('Show detailed information about a project')
    .action(async (name: string) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new ProjectInspectCommand({
        getToken: () => configStore.getToken(),
        getSelf: () => accountOfToken(configStore.getToken()),
        getProject: async (projectName: string) => {
          return apiClient.get<{ id: string; name: string; team: string; created_at: string; created_by?: string }>(
            `/api/v1/projects/${encodeURIComponent(projectName)}`
          );
        },
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute(name, { json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Project inspect timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'PROJECT_INSPECT_TIMEOUT', error: err.message, exit_code: 1 }));
        } else {
          writeError(err.message);
        }
        return 1;
      });
    });

  projectCmd
    .command('create <name>')
    .description('Create a new project')
    .action(async (name: string) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new ProjectCreateCommand({
        getToken: () => configStore.getToken(),
        createProject: async (projectName: string) => {
          return apiClient.post<{ id: string; name: string; team: string; created_at: string }>(
            '/api/v1/projects',
            { name: projectName }
          );
        },
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute(name, { json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Project create timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'PROJECT_CREATE_TIMEOUT', error: err.message, exit_code: 1 }));
        } else {
          writeError(err.message);
        }
        return 1;
      });
    });
}

/**
 * Reads the account a session token was issued to, from its `sub` and `email` claims.
 * Null for a token that is not a JWT, such as an API key, or that lacks either claim.
 * The token is not verified here: the API does that, and this only labels output.
 */
export function accountOfToken(token: string | null): { id: string; email: string } | null {
  const payload = token?.split('.')[1];
  if (!payload) {
    return null;
  }
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown; email?: unknown };
    if (typeof claims.sub === 'string' && typeof claims.email === 'string' && claims.sub && claims.email) {
      return { id: claims.sub, email: claims.email };
    }
  } catch {
    // Not a JWT payload: there is no account to read from it.
  }
  return null;
}
