// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors
//
// T2.6 of plan 2026-05-26-maturity-3-62-to-4-0-roadmap:
// Wire the `loopscale doctor` command (commands/doctor.ts, M01 audit gap).
// The DoctorCommand was fully implemented but never registered — closing
// that orphan-wiring gap here.

import { resolve } from 'path';
import { execSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';

import { ApiClient, ApiError, ApiUnreachableError } from '../api/client';
import { DoctorCommand } from '../commands/doctor';
import { DESCRIPTOR_FILE_NAMES, findLoopScaleYaml } from '../adapters/loopscale-yaml';
import { CommandDeps } from './types';

function getCliVersion(): string {
  try {
    const pkgPath = resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function findRepoRoot(cwd: string): string {
  try {
    const root = execSync('git rev-parse --show-toplevel', { cwd, stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
    return root || cwd;
  } catch {
    return cwd;
  }
}

export function registerDiagnosticsCommands(deps: CommandDeps): void {
  const { program, configStore, isCI, writeTo, writeError, getGlobalOpts } = deps;

  program
    .command('doctor')
    .description('Run a health check on the CLI environment')
    .action(async () => {
      const globalOpts = getGlobalOpts();

      const doctorCmd = new DoctorCommand({
        getToken: () => configStore.getToken(),
        validateToken: async (token: string) => {
          try {
            const client = new ApiClient({ baseURL: deps.apiUrl, token });
            const result = await client.get<{ email: string }>('/api/v1/auth/whoami');
            return { valid: true, email: result.email ?? null };
          } catch (err) {
            if (err instanceof ApiError && (err.statusCode === 401 || err.statusCode === 403)) {
              return { valid: false, email: null };
            }
            throw err;
          }
        },
        pingAPI: async () => {
          let url: string;
          try {
            url = deps.apiUrl;
          } catch (err) {
            // LOOPSCALE_URL is not set (#92): the error says how to set it.
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
          const started = Date.now();
          try {
            const resp = await globalThis.fetch(`${url}/api/v1/health`, {
              signal: AbortSignal.timeout(5000),
            });
            const latencyMs = Date.now() - started;
            if (resp.ok) return { ok: true, latencyMs };
            return { ok: false, error: `HTTP ${resp.status} from ${url}`, latencyMs };
          } catch (err) {
            return { ok: false, error: new ApiUnreachableError(url, err).message };
          }
        },
        readProjectConfig: () => {
          const cwd = process.cwd();
          const gitRoot = findRepoRoot(cwd);
          try {
            const result = findLoopScaleYaml(cwd, gitRoot);
            if (result?.parseError) {
              // findLoopScaleYaml returns a parse error instead of throwing (#104).
              return { exists: true, valid: false, error: result.parseError };
            }
            if (!result) {
              const present = DESCRIPTOR_FILE_NAMES.find((name) => existsSync(resolve(cwd, name)));
              if (present) {
                return { exists: true, valid: false, error: `${present} present but could not be parsed` };
              }
              return { exists: false, valid: false };
            }
            return { exists: true, valid: true };
          } catch (err) {
            return { exists: true, valid: false, error: err instanceof Error ? err.message : 'parse error' };
          }
        },
        getCliVersion,
        writeTo,
        writeError,
        isCI,
      });

      const exitCode = await doctorCmd.execute({ json: globalOpts.json });
      process.exitCode = exitCode;
    });
}
