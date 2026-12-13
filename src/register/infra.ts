// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import * as childProcess from 'child_process';
import { ApiClient } from '../api/client';
import { BuildListCommand } from '../commands/build-list';
import { BuildInspectCommand } from '../commands/build-inspect';
import { CancelCommand } from '../commands/cancel';
import { SecretSetCommand, SecretListCommand, SecretDeleteCommand } from '../commands/secret';
import { promptConfirm } from '../output/prompt-confirm';
import { BillingCommand } from '../commands/billing';
import { ConnectCommand, DisconnectCommand, type ConnectionInfo } from '../commands/connect';
import { API_REQUEST_TIMEOUT_MS, getDashboardUrl } from '../config/constants';
import { getGitRoot } from '../adapters/git';
import { findLoopScaleYaml, type LoopScaleYamlResult } from '../adapters/loopscale-yaml';
import { findServicesJson, loopscaleYamlFromServicesJson } from '../adapters/services-json';
import { openBrowser } from '../auth/open-browser';
import { CommandDeps } from './types';

/**
 * loopscale#165 — resolve o manifesto do projeto por AMBOS os formatos: o `loopscale.yaml` legado (preferido,
 * por compatibilidade) e, na ausencia dele, o `.loopscale/services.json` v2 que o loopzero gera.
 *
 * `deploy`, `status` e `logs` ja liam o v2; `secret` nao, entao um projeto v2-puro deployava e nao
 * conseguia gerenciar secrets. A escolha da fonte fica AQUI, na raiz de composicao — os comandos
 * seguem consumindo um unico `LoopScaleYamlResult`.
 */
function findProjectManifest(): LoopScaleYamlResult | null {
  const gitRoot = getGitRoot() ?? process.cwd();
  const legacy = findLoopScaleYaml(process.cwd(), gitRoot);
  if (legacy) {
    return legacy;
  }
  const servicesJson = findServicesJson(process.cwd(), gitRoot);
  return servicesJson ? loopscaleYamlFromServicesJson(servicesJson.path) : null;
}

/** Shown when the API offers no billing for the account (#99). */
function billingUnavailableMessage(): string {
  return `Billing is not available for this account from the CLI. Open ${getDashboardUrl()} to manage your plan.`;
}

export function registerInfraCommands(deps: CommandDeps): void {
  const { program, configStore, isCI, writeTo, writeError, getGlobalOpts, handleUnauthorized, withTimeout } = deps;

  // --- build ---
  const buildCmd = program
    .command('build')
    .description('Manage builds');

  buildCmd
    .command('list')
    .description('List recent builds')
    .option('--env <name>', 'Filter by environment')
    .option('--limit <n>', 'Max builds to show')
    .option('--project <name>', 'Project name (default: the one in loopscale.yaml)')
    .action(async (cmdOpts: { env?: string; limit?: string; project?: string }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const buildListCmd = new BuildListCommand({
        getToken: () => configStore.getToken(),
        findLoopScaleYaml: findProjectManifest,
        listBuilds: async (project: string, env?: string, limit?: number) => {
          const params = new URLSearchParams();
          if (env) params.set('env', env);
          if (limit) params.set('limit', String(limit));
          const query = params.toString();
          const path = `/api/v1/projects/${encodeURIComponent(project)}/builds${query ? `?${query}` : ''}`;
          return apiClient.get(path);
        },
        writeTo,
        writeError,
      });

      const limit = cmdOpts.limit ? parseInt(cmdOpts.limit, 10) : undefined;
      const exitCode = await withTimeout(
        buildListCmd.execute({ env: cmdOpts.env, limit, project: cmdOpts.project, json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Build list request timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'BUILD_LIST_TIMEOUT', error: err.message, exit_code: 1 }));
        } else {
          writeError(err.message);
        }
        return 1;
      });
      process.exitCode = exitCode;
    });

  buildCmd
    .command('inspect <build-id>')
    .description('Show build details')
    .action(async (buildId: string) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const buildInspectCmd = new BuildInspectCommand({
        getToken: () => configStore.getToken(),
        getBuild: async (id: string) => {
          return apiClient.get(`/api/v1/builds/${encodeURIComponent(id)}`);
        },
        writeTo,
        writeError,
      });

      const exitCode = await withTimeout(
        buildInspectCmd.execute(buildId, { json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Build inspect request timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'BUILD_INSPECT_TIMEOUT', error: err.message, exit_code: 1 }));
        } else {
          writeError(err.message);
        }
        return 1;
      });
      process.exitCode = exitCode;
    });

  // CHG-2026-04-23-AUDIT-30: `loopscale build cancel <id>` alias for
  // discoverability. Modern CLIs use `<resource> <verb>`; users
  // exploring `loopscale build --help` expect `cancel` under the build
  // namespace alongside `list` and `inspect`. Top-level
  // `loopscale cancel <id>` (in register/deploy.ts) is preserved for
  // script compatibility.
  buildCmd
    .command('cancel <build-id>')
    .description('Cancel a running or queued build')
    .action(async (buildId: string) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cancelCmd = new CancelCommand({
        getToken: () => configStore.getToken(),
        cancelBuild: async (id: string) => {
          return apiClient.post(`/api/v1/builds/${encodeURIComponent(id)}/cancel`, {});
        },
        writeTo,
        writeError,
      });

      const exitCode = await withTimeout(
        cancelCmd.execute(buildId, { json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Cancel timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'CANCEL_TIMEOUT', error: err.message, exit_code: 3 }));
        } else {
          writeError(err.message);
        }
        return 3;
      });
      process.exitCode = exitCode;
    });

  // --- secret ---
  const secretCmd = program
    .command('secret')
    .description('Manage application secrets');

  secretCmd
    .command('set <nameValue>')
    .description('Set a secret (format: NAME=value)')
    .option('--env <name>', 'Target environment', 'production')
    .option('--app <name>', 'Target app')
    .action(async (nameValue: string, cmdOpts: { env?: string; app?: string }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new SecretSetCommand({
        getToken: () => configStore.getToken(),
        findLoopScaleYaml: findProjectManifest,
        setSecret: async (project: string, name: string, value: string, env: string, app: string) => {
          return apiClient.post<{ name: string; environment: string; app: string; created: boolean }>(`/api/v1/secrets?project=${encodeURIComponent(project)}`, {
            name, value, environment: env, app,
          });
        },
        listSecrets: async () => ({ secrets: [] as Array<{ name: string; environment: string; app: string }> }),
        deleteSecret: async () => ({ name: '', deleted: false }),
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ nameValue, env: cmdOpts.env, app: cmdOpts.app, json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Secret set timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'SECRET_TIMEOUT', error: err.message, exit_code: 3 }));
        } else {
          writeError(err.message);
        }
        return 3;
      });
    });

  secretCmd
    .command('list')
    .description('List secret names (never values)')
    .option('--env <name>', 'Target environment', 'production')
    .action(async (cmdOpts: { env?: string }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new SecretListCommand({
        getToken: () => configStore.getToken(),
        findLoopScaleYaml: findProjectManifest,
        setSecret: async () => ({ name: '', environment: '', app: '', created: false }),
        listSecrets: async (project: string, env: string) => {
          return apiClient.get<{ secrets: Array<{ name: string; environment: string; app: string }> }>(`/api/v1/secrets?project=${encodeURIComponent(project)}&env=${encodeURIComponent(env)}`);
        },
        deleteSecret: async () => ({ name: '', deleted: false }),
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ env: cmdOpts.env, json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Secret list timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'SECRET_TIMEOUT', error: err.message, exit_code: 3 }));
        } else {
          writeError(err.message);
        }
        return 3;
      });
    });

  secretCmd
    .command('delete <name>')
    .description('Delete a secret')
    .option('--env <name>', 'Target environment', 'production')
    .option('--app <name>', 'Target app')
    .option('--yes', 'Skip confirmation')
    .action(async (name: string, cmdOpts: { env?: string; app?: string; yes?: boolean }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const yamlResult = findProjectManifest();

      const project = yamlResult?.content?.project ?? '';

      const cmd = new SecretDeleteCommand({
        getToken: () => configStore.getToken(),
        findLoopScaleYaml: () => yamlResult,
        setSecret: async () => ({ name: '', environment: '', app: '', created: false }),
        listSecrets: async () => ({ secrets: [] as Array<{ name: string; environment: string; app: string }> }),
        deleteSecret: async (_proj: string, secretName: string, env: string, app: string) => {
          return apiClient.del<{ name: string; deleted: boolean }>(
            `/api/v1/secrets/${encodeURIComponent(secretName)}?project=${encodeURIComponent(project)}&environment=${encodeURIComponent(env)}&app=${encodeURIComponent(app)}`,
          );
        },
        // #164 — era o `readline` inline SEM handler de `close`: em EOF a Promise nunca
        // resolvia, e o `withTimeout` de 40 s abaixo surgia como "timed out. Check your
        // connection". `promptConfirm` (CHG-2026-04-23-AUDIT-9) existe exatamente para
        // eliminar esse padrão — recusa em stdin sem TTY e trata EOF como "n".
        confirm: promptConfirm,
        writeTo,
        writeError,
        isCI,
        isNonInteractive: !process.stdin.isTTY,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ name, env: cmdOpts.env, app: cmdOpts.app, yes: cmdOpts.yes, json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Secret delete timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) {
          writeTo(JSON.stringify({ code: 'SECRET_TIMEOUT', error: err.message, exit_code: 3 }));
        } else {
          writeError(err.message);
        }
        return 3;
      });
    });

  // --- connect (GitHub App auto-deploy) ---
  program
    .command('connect')
    .description('Connect a GitHub repository for auto-deploy on push')
    .option('--repo <owner/repo>', 'GitHub repository (auto-detected from git remote)')
    .option('--branch <branch>', 'Default branch for production deploys', 'main')
    .option('--installation-id <id>', 'GitHub App installation ID')
    .action(async (opts: { repo?: string; branch?: string; installationId?: string }) => {
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new ConnectCommand({
        getToken: () => configStore.getToken(),
        getGitRemote: () => {
          try {
            return childProcess.execSync('git remote get-url origin', { encoding: 'utf-8' }).trim();
          } catch { return null; }
        },
        // loopscale#165 — mesma lacuna do `secret`: `connect`/`disconnect` liam so o `loopscale.yaml`
        // legado, entao num projeto v2-puro nao havia nome de projeto para resolver.
        getProjectName: () => findProjectManifest()?.content?.project ?? null,
        connectRepo: async (project, body) => apiClient.post(`/api/v1/projects/${encodeURIComponent(project)}/connect`, body),
        disconnectRepo: async (project) => apiClient.del(`/api/v1/projects/${encodeURIComponent(project)}/connect`),
        getConnection: async (project) => apiClient.get<ConnectionInfo>(`/api/v1/projects/${encodeURIComponent(project)}/connect`).catch(() => null),
        writeTo,
        writeError,
      });

      process.exitCode = await cmd.execute({
        repo: opts.repo,
        branch: opts.branch,
        installationId: opts.installationId ? parseInt(opts.installationId, 10) : undefined,
        json: getGlobalOpts().json,
      });
    });

  program
    .command('disconnect')
    .description('Disconnect GitHub repository (stop auto-deploy)')
    .action(async () => {
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new DisconnectCommand({
        getToken: () => configStore.getToken(),
        getGitRemote: () => null,
        // loopscale#165 — mesma lacuna do `secret`: `connect`/`disconnect` liam so o `loopscale.yaml`
        // legado, entao num projeto v2-puro nao havia nome de projeto para resolver.
        getProjectName: () => findProjectManifest()?.content?.project ?? null,
        connectRepo: async () => { throw new Error('not used'); },
        disconnectRepo: async (project) => apiClient.del(`/api/v1/projects/${encodeURIComponent(project)}/connect`),
        getConnection: async () => null,
        writeTo,
        writeError,
      });

      process.exitCode = await cmd.execute({ json: getGlobalOpts().json });
    });

  // --- billing ---
  const billingCmd = program
    .command('billing')
    .description('View plan and usage, or open the billing portal');

  billingCmd
    .command('portal')
    .description('Open the billing portal in your browser')
    .action(async () => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.cloudUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new BillingCommand({
        getBilling: async () => apiClient.get('/api/v1/billing'),
        // Plan T1.1: portal is POST per api/internal/server/router.go (Stripe
        // Customer Portal session creation has side effects). Pre-fix CLI
        // used GET → 405 → wrapped as BILLING_TIMEOUT.
        getPortalURL: async () => apiClient.post('/api/v1/billing/portal', {}),
        openBrowser,
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ json: globalOpts.json, subcommand: 'portal' }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Billing portal request timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        // Plan T1.1 (2026-05-14): distinguish endpoint-missing /
        // billing-not-configured (404, 405, 501, NO_STRIPE_CUSTOMER,
        // "payment method on file") from real timeout. All map to
        // BILLING_NOT_AVAILABLE exit 1 with an actionable message instead
        // of the misleading BILLING_TIMEOUT exit 3.
        const msg = err.message;
        const isBillingMissing = /\b(404|405|501)\b/.test(msg)
          || /endpoint does not exist|not implemented|not available/i.test(msg)
          || /HTTP method is not supported/i.test(msg)
          || /NO_STRIPE_CUSTOMER|payment method on file/i.test(msg);
        if (isBillingMissing) {
          const friendly = billingUnavailableMessage();
          if (globalOpts.json) { writeTo(JSON.stringify({ code: 'BILLING_NOT_AVAILABLE', error: friendly, exit_code: 1 })); }
          else { writeError(friendly); }
          return 1;
        }
        if (globalOpts.json) { writeTo(JSON.stringify({ code: 'BILLING_TIMEOUT', error: msg, exit_code: 3 })); }
        else { writeError(msg); }
        return 3;
      });
    });

  billingCmd
    .action(async () => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.cloudUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const cmd = new BillingCommand({
        getBilling: async () => apiClient.get('/api/v1/billing'),
        // Plan T1.1: portal is POST per api/internal/server/router.go (Stripe
        // Customer Portal session creation has side effects). Pre-fix CLI
        // used GET → 405 → wrapped as BILLING_TIMEOUT.
        getPortalURL: async () => apiClient.post('/api/v1/billing/portal', {}),
        openBrowser,
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.execute({ json: globalOpts.json }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Billing request timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        // Plan T1.1 (2026-05-14): same logic as portal — endpoint-missing
        // (404/405/501) → BILLING_NOT_AVAILABLE exit 1, not BILLING_TIMEOUT
        // exit 3.
        const msg = err.message;
        const isBillingMissing = /\b(404|405|501)\b/.test(msg)
          || /endpoint does not exist|not implemented|not available/i.test(msg)
          || /HTTP method is not supported/i.test(msg);
        if (isBillingMissing) {
          const friendly = billingUnavailableMessage();
          if (globalOpts.json) { writeTo(JSON.stringify({ code: 'BILLING_NOT_AVAILABLE', error: friendly, exit_code: 1 })); }
          else { writeError(friendly); }
          return 1;
        }
        if (globalOpts.json) { writeTo(JSON.stringify({ code: 'BILLING_TIMEOUT', error: msg, exit_code: 3 })); }
        else { writeError(msg); }
        return 3;
      });
    });

  // --- audit ---
  program
    .command('audit')
    .description('View audit log (requires admin or owner role)')
    .option('--action <action>', 'Filter by action (e.g., project.created)')
    .option('--since <date>', 'Filter by date (e.g., 2026-04-01)')
    .action(async (cmdOpts: { action?: string; since?: string }) => {
      const globalOpts = getGlobalOpts();
      const apiClient = new ApiClient({ baseURL: deps.apiUrl, token: configStore.getToken() ?? undefined, onUnauthorized: handleUnauthorized });

      const { AuditCommand } = await import('../commands/audit');
      const cmd = new AuditCommand({
        getToken: () => configStore.getToken(),
        getAudit: async (action?: string, since?: string) => {
          const params = new URLSearchParams();
          if (action) params.set('action', action);
          if (since) params.set('since', since);
          params.set('limit', '20');
          return apiClient.get(`/api/v1/audit?${params.toString()}`);
        },
        writeTo,
        writeError,
      });

      process.exitCode = await withTimeout(
        cmd.run({
          json: globalOpts.json,
          action: cmdOpts.action,
          since: cmdOpts.since,
        }),
        API_REQUEST_TIMEOUT_MS + 10_000,
        'Audit log request timed out. Check your connection and try again.',
      ).catch((err: Error) => {
        if (globalOpts.json) { writeTo(JSON.stringify({ code: 'AUDIT_TIMEOUT', error: err.message, exit_code: 3 })); }
        else { writeError(err.message); }
        return 3;
      });
    });
}
