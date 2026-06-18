// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors
//
// CHG-2026-04-28-LAYERED-BOOTSTRAP — T3.1 + T3.2.
// `loopscale platform install` is the SOLE installation entry point. The
// optional `--provider` flag controls whether L1 (cloud infra) is
// provisioned via Pulumi BEFORE L2 (Helmfile sync). When unset, the CLI
// runs in standalone mode (single existing K8s cluster).

import * as fs from 'fs';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';
import {
  PlatformConfig,
  validateCluster,
  getPlatformStatus,
} from '../installer';
import {
  helmfileSync,
  helmfileDestroy,
  resolveHelmfilePath,
} from '../installer/helmfile-runner';
import {
  pulumiUp,
  pulumiOutputs,
  pulumiDestroy,
  resolvePulumiProjectDir,
  resolveProjectRoot,
} from '../installer/pulumi-runner';
import { runPreflight, formatPreflightResult } from '../installer/preflight';
import { runHealthCheck } from '../installer/health-checks';
import { detectDrift } from '../installer/drift';
import { decideRestore } from '../installer/secret-backups';

export interface PlatformDeps {
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
}

export interface PlatformInstallOptions {
  valuesFile: string;
  profile?: string;
  provider?: 'digitalocean' | 'aws' | 'k3d';
  dryRun?: boolean;
  skipInfra?: boolean;
  /** From CLI: --restore-secrets <file> */
  restoreSecretsFile?: string;
  /** From CLI: --no-restore-secrets */
  skipRestoreSecrets?: boolean;
  /** From CLI global: --json. Emits per-step JSONL to stdout, suppresses prose. */
  json?: boolean;
  /**
   * From CLI: --validate-l3. After Step 6 reaches phase=Ready, run the L3
   * 100-tenant smoke test (TestRealDeploy_L3RealisticWithChurn) as a release
   * gate (DoD #20 / ADR D5). If L3 fails, exit code 5 (partial failure: install
   * is up, but capacity assertions miss). Skipped silently when phase!=Ready.
   * CHG-2026-04-30-INFRA-PARITY / T8.1.
   */
  validateL3?: boolean;
}

/**
 * Maps L1 Pulumi outputs to env vars consumed by Helmfile L2 + scripts.
 */
function pulumiOutputsToEnv(outputs: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {};
  const map: Record<string, string> = {
    dbHost: 'LOOPDB_HOST',
    dbPort: 'LOOPDB_PORT',
    dbName: 'LOOPDB_NAME',
    dbUser: 'LOOPDB_USER',
    dbPassword: 'LOOPDB_PASSWORD',
    dbUri: 'LOOPDB_URI',
    bucketName: 'LOOPSCALE_BUCKET_NAME',
    bucketEndpoint: 'LOOPSCALE_BUCKET_ENDPOINT',
    registryEndpoint: 'LOOPSCALE_REGISTRY_ENDPOINT',
    registryName: 'LOOPSCALE_REGISTRY_NAME',
    cfTunnelToken: 'LOOPSCALE_CF_TUNNEL_TOKEN',
    cfKvNamespaceId: 'LOOPSCALE_CF_KV_NAMESPACE',
    harborRedisHost: 'LOOPSCALE_HARBOR_REDIS_HOST',
    harborRedisPort: 'LOOPSCALE_HARBOR_REDIS_PORT',
    harborRedisPassword: 'LOOPSCALE_HARBOR_REDIS_PASSWORD',
    mgmtKubeconfig: 'LOOPSCALE_MGMT_KUBECONFIG_RAW',
    buildKubeconfig: 'LOOPSCALE_BUILD_KUBECONFIG_RAW',
    runtimeKubeconfig: 'LOOPSCALE_RUNTIME_KUBECONFIG_RAW',
    runtime2Kubeconfig: 'LOOPSCALE_RUNTIME2_KUBECONFIG_RAW',
  };
  for (const [k, envName] of Object.entries(map)) {
    const v = outputs[k];
    if (v == null) continue;
    env[envName] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return env;
}

/**
 * Resolved, shared state threaded through every install phase. Built once by
 * resolveInstallContext so each step is a small, single-responsibility unit.
 */
interface InstallContext {
  deps: PlatformDeps;
  opts: PlatformInstallOptions;
  config: PlatformConfig;
  isJson: boolean;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
  progress: (
    step: string,
    phase: string,
    status: 'running' | 'complete' | 'failed' | 'skipped',
    extra?: Record<string, unknown>,
  ) => void;
  environment: string;
  isMultiCluster: boolean;
  useInfra: boolean;
  projectRoot: string;
}

/**
 * Parse options, load + validate the values file, derive environment/flags, and
 * print the banner. Returns the InstallContext on success or an exit code.
 */
function resolveInstallContext(
  deps: PlatformDeps,
  optsOrFile: PlatformInstallOptions | string,
  legacyProfile?: string,
): InstallContext | number {
  const { writeError } = deps;
  // Backwards-compat: callers may pass (deps, valuesFile, profile) (old signature).
  const opts: PlatformInstallOptions =
    typeof optsOrFile === 'string'
      ? { valuesFile: optsOrFile, profile: legacyProfile }
      : optsOrFile;

  // CHG-2026-04-30-INFRA-PARITY / T2.2 — `--json` mode emits JSONL per step
  // and suppresses prose, so CI pipelines can pipe to jq. Final emission is
  // a summary {status, components, errors}. Rule 5 stable contract.
  const isJson = opts.json === true || process.argv.includes('--json');
  const progress = (step: string, phase: string, status: 'running' | 'complete' | 'failed' | 'skipped', extra?: Record<string, unknown>): void => {
    if (isJson) {
      deps.writeTo(JSON.stringify({ step, phase, status, ts: new Date().toISOString(), ...extra }));
    }
  };
  // writeTo emits prose only when not in --json mode. Errors always go to stderr.
  const writeTo = (msg: string): void => {
    if (!isJson) deps.writeTo(msg);
  };

  // Load customer values
  let config: PlatformConfig;
  try {
    const raw = fs.readFileSync(opts.valuesFile, 'utf-8');
    config = yaml.load(raw) as PlatformConfig;
    if (opts.profile) config.profile = opts.profile as PlatformConfig['profile'];
    if (!config.profile) config.profile = 'minimal';
    if (opts.provider) config.provider = opts.provider;
  } catch {
    writeError(`Failed to read values file: ${opts.valuesFile}`);
    return 1;
  }

  if (!config.domain) {
    writeError('Missing required field: domain');
    return 1;
  }

  const useInfra = !!config.provider && !opts.skipInfra;
  const isMultiCluster = !!config.provider;
  const projectRoot = resolveProjectRoot();
  // Pick environment:
  //   --provider set + profile=production → prod
  //   --provider set + profile=minimal    → dev
  //   no --provider                       → standalone (single cluster)
  // Note: --skip-infra with --provider still uses the cloud environment
  // (to match cached outputs and select correct cluster roles).
  const environment = !isMultiCluster
    ? 'standalone'
    : config.profile === 'production'
      ? 'prod'
      : 'dev';

  writeTo('');
  writeTo('  LoopScale Platform Installer');
  writeTo('  =======================');
  writeTo(`  Domain:      ${config.domain}`);
  writeTo(`  Profile:     ${config.profile}`);
  writeTo(`  Provider:    ${config.provider ?? 'standalone (existing cluster)'}`);
  writeTo(`  Environment: ${environment}`);
  if (opts.dryRun) writeTo('  Mode:        DRY RUN (helmfile diff)');
  writeTo('');

  return {
    deps, opts, config, isJson, writeTo, writeError, progress,
    environment, isMultiCluster, useInfra, projectRoot,
  };
}

/** Step 1 — validate config + cluster reachability. Returns exit code or null. */
function stepValidate(ctx: InstallContext): number | null {
  const { writeTo, writeError, config, isMultiCluster } = ctx;
  ctx.progress('1/6', 'validate', 'running'); writeTo('Step 1/6: Validating configuration...');
  if (!isMultiCluster) {
    const validation = validateCluster();
    for (const check of validation.checks) {
      writeTo(`  ${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`);
    }
    if (!validation.valid) {
      writeError('Cluster validation failed. Either fix the cluster or pass --provider <name>.');
      return 1;
    }
  } else {
    writeTo(`  ✓ provider=${config.provider} — cluster will be provisioned`);
  }
  return null;
}

/** Step 2 — preflight tooling/token checks. Returns exit code or null. */
function stepPreflight(ctx: InstallContext): number | null {
  const { writeTo, writeError, config } = ctx;
  ctx.progress('2/6', 'preflight', 'running'); writeTo('Step 2/6: Preflight checks...');
  const preflightResult = runPreflight({
    provider: config.provider,
    cfAccountId: config.providerConfig?.cfAccountId,
    cfZoneId: config.providerConfig?.cfZoneId,
  });
  formatPreflightResult(preflightResult, writeTo);
  if (!preflightResult.ok) {
    writeError('Preflight checks failed. Fix the issues above and retry.');
    return 1;
  }
  return null;
}

/**
 * Step 3 — provision (or skip) cloud infrastructure. Returns the L1→L2 env map
 * on success, or an exit code on failure.
 */
function stepInfrastructure(ctx: InstallContext): { extraEnv: Record<string, string> } | number {
  const { writeTo, writeError, config, opts, environment, useInfra, projectRoot } = ctx;
  let extraEnv: Record<string, string> = {};
  if (useInfra) {
    ctx.progress('3/6', 'infrastructure', 'running'); writeTo('Step 3/6: Provisioning cloud infrastructure (Pulumi L1)...');
    const pulumiCtx = {
      projectDir: resolvePulumiProjectDir(projectRoot),
      stack: environment,
      streamOutput: true,
      extraEnv: {
        ...(config.providerConfig?.digitaloceanToken
          ? { DIGITALOCEAN_TOKEN: config.providerConfig.digitaloceanToken }
          : {}),
        ...(config.providerConfig?.cfApiToken
          ? { CLOUDFLARE_API_TOKEN: config.providerConfig.cfApiToken }
          : {}),
      },
    };
    if (!opts.dryRun) {
      const result = pulumiUp(pulumiCtx);
      if (result.status !== 'success') {
        writeError(`  ✗ pulumi up failed (exit ${result.exitCode})`);
        return 3;
      }
      writeTo(`  ✓ pulumi up complete (${(result.durationMs / 1000).toFixed(1)}s)`);
    } else {
      writeTo('  (dry-run: skipping pulumi up)');
    }

    // Read outputs
    const outputs = pulumiOutputs(pulumiCtx, true);
    if (!outputs) {
      writeError('  ✗ failed to read pulumi outputs');
      return 3;
    }
    extraEnv = pulumiOutputsToEnv(outputs);
    writeTo(`  ✓ stack outputs captured: ${Object.keys(extraEnv).length} env vars`);

    // Cache outputs for --skip-infra retry (ADR D5)
    const cacheDir = `${process.env.HOME}/.loopscale`;
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const cachePath = `${cacheDir}/pulumi-outputs.json`;
    fs.writeFileSync(cachePath, JSON.stringify({ environment, outputs }, null, 2), { mode: 0o600 });
  } else if (opts.skipInfra && config.provider) {
    // --skip-infra retry: read cached outputs from previous L1 run
    writeTo('Step 3/6: Skipping infrastructure (--skip-infra) — reading cached outputs...');
    const cachePath = `${process.env.HOME}/.loopscale/pulumi-outputs.json`;
    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
        if (cached.environment === environment && cached.outputs) {
          extraEnv = pulumiOutputsToEnv(cached.outputs);
          writeTo(`  ✓ cached outputs loaded: ${Object.keys(extraEnv).length} env vars`);
        } else {
          writeTo(`  ! cached outputs are for environment '${cached.environment}', expected '${environment}' — proceeding without`);
        }
      } catch {
        writeTo('  ! failed to parse cached outputs — proceeding without');
      }
    } else {
      writeTo('  ! no cached outputs found — run without --skip-infra first');
    }
  } else {
    writeTo('Step 3/6: Skipping infrastructure (no --provider) — using existing cluster');
  }
  return { extraEnv };
}

/**
 * Step 3.5 — restore tenant Secrets from a prior backup (ADR D2). Returns an
 * exit code on failure or null to continue.
 */
async function stepRestoreSecrets(ctx: InstallContext): Promise<number | null> {
  const { writeTo, writeError, opts } = ctx;
  if (opts.dryRun) return null;

  const decision = decideRestore({
    isCI: process.env.CI === 'true',
    restoreFile: opts.restoreSecretsFile,
    skip: opts.skipRestoreSecrets,
  });
  switch (decision.action) {
    case 'restore': {
      writeTo(`Step 3.5/6: Restoring Secrets from ${decision.file}...`);
      const r = spawnSync('kubectl', ['apply', '-f', decision.file], { stdio: 'inherit' });
      if (r.status !== 0) {
        writeError('  ✗ kubectl apply failed during Secret restore');
        return 3;
      }
      writeTo('  ✓ Secrets restored');
      break;
    }
    case 'fail':
      writeError(`Step 3.5/6: ${decision.error}`);
      return 1;
    case 'prompt': {
      writeTo(`Step 3.5/6: Found Secret backup ${decision.latest.path} (${decision.latest.mtime.toISOString()}).`);
      const { createInterface } = await import('readline');
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((resolve) =>
        rl.question('  Restore Secrets from this backup before helmfile sync? (yes/no) ', (a) => {
          rl.close();
          resolve(a.trim().toLowerCase());
        }),
      );
      if (answer === 'yes' || answer === 'y') {
        const r = spawnSync('kubectl', ['apply', '-f', decision.latest.path], { stdio: 'inherit' });
        if (r.status !== 0) {
          writeError('  ✗ kubectl apply failed during Secret restore');
          return 3;
        }
        writeTo('  ✓ Secrets restored');
      } else {
        writeTo('  Skipped Secret restore (operator declined)');
      }
      break;
    }
    case 'skip':
      writeTo(`Step 3.5/6: Skipping Secret restore (${decision.reason})`);
      break;
  }
  return null;
}

/**
 * Step 4 — Helmfile bootstrap per cluster role, each gated by a health check.
 * Returns an exit code on failure or null to continue.
 */
function stepBootstrap(ctx: InstallContext, extraEnv: Record<string, string>): number | null {
  const { writeTo, writeError, config, opts, environment, isMultiCluster, projectRoot } = ctx;
  ctx.progress('4/6', 'helmfile', 'running'); writeTo('Step 4/6: Installing platform via Helmfile...');
  const clusterRoles: Array<'mgmt' | 'build' | 'runtime'> = isMultiCluster
    ? ['build', 'mgmt', 'runtime']
    : ['mgmt']; // standalone

  for (const role of clusterRoles) {
    const filePath = resolveHelmfilePath(projectRoot, role);
    const kubeconfig = isMultiCluster ? `${process.env.HOME}/.kube/loopscale-${role}.yaml` : undefined;

    // Pre-sync secret generation (replaces helmfile prepare hooks; idempotent).
    if (!opts.dryRun) {

      const presyncEnv = { ...process.env, ...extraEnv, ...(kubeconfig ? { KUBECONFIG: kubeconfig } : {}) };
      const presyncScripts: Array<{ script: string; args: string[] }> = role === 'build'
        ? [
            { script: 'install-local-path-provisioner.sh', args: [environment] },
            { script: 'generate-build-secrets.sh', args: [environment] },
          ]
        : role === 'runtime'
          ? [{ script: 'generate-runtime-secrets.sh', args: [environment, 'runtime'] }]
          : [{ script: 'generate-secrets.sh', args: [environment, 'mgmt'] }];

      for (const { script, args } of presyncScripts) {
        const scriptPath = `${projectRoot}/infra/helmfile/scripts/${script}`;
        writeTo(`  → presync ${script}`);
        const psr = spawnSync('bash', [scriptPath, ...args], { env: presyncEnv, stdio: 'inherit' });
        if (psr.status !== 0) {
          writeError(`  ✗ ${script} failed`);
          return 3;
        }
      }
    }

    writeTo(`  → helmfile ${role} (${environment})`);
    const result = helmfileSync({
      filePath,
      environment,
      streamOutput: true,
      dryRun: opts.dryRun,
      extraEnv,
      kubeconfig,
    });
    if (result.status !== 'success') {
      writeError(`  ✗ helmfile ${role} failed (exit ${result.exitCode})`);
      return 3;
    }
    writeTo(`  ✓ helmfile ${role} complete (${(result.durationMs / 1000).toFixed(1)}s)`);

    // Health gate: verify cluster role is healthy before proceeding to the next.
    if (!opts.dryRun) {
      writeTo(`  → health-check ${role}`);
      const hc = runHealthCheck(role, {
        domain: config.domain,
        extraEnv: { ...extraEnv, LOOPSCALE_PROFILE: environment },
      });
      if (hc.status !== 'pass') {
        writeError(`  ✗ health-check ${role} failed (exit ${hc.exitCode})`);
        if (hc.stderr) writeError(`    ${hc.stderr.split('\n').slice(-3).join('\n    ')}`);
        return 3;
      }
      writeTo(`  ✓ health-check ${role} passed (${(hc.durationMs / 1000).toFixed(1)}s)`);
    }
  }
  return null;
}

/** Step 5 — cross-cluster wiring (multi-cluster only). Returns exit code or null. */
function stepWire(ctx: InstallContext, extraEnv: Record<string, string>): number | null {
  const { writeTo, writeError, opts, environment, isMultiCluster, projectRoot } = ctx;
  ctx.progress('5/6', 'wire', 'running'); writeTo('Step 5/6: Wiring cross-cluster connectivity...');
  if (isMultiCluster && !opts.dryRun) {

    const wireScript = `${projectRoot}/infra/helmfile/scripts/wire-clusters.sh`;
    const wireResult = spawnSync('bash', [wireScript, environment], {
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    });
    if (wireResult.status !== 0) {
      writeError('  ✗ wire-clusters.sh failed');
      return 3;
    }
    writeTo('  ✓ cross-cluster wiring complete');
  } else {
    writeTo('  (skipping cross-cluster wiring — standalone mode)');
  }
  return null;
}

/**
 * Step 6 (+6.5 L3 smoke) — validate the live install. Returns an exit code on
 * failure or null to continue to the success summary.
 */
function stepValidateInstall(ctx: InstallContext): number | null {
  const { deps, writeTo, writeError, config, opts, isJson } = ctx;
  ctx.progress('6/6', 'validate-install', 'running'); writeTo('Step 6/6: Validating installation...');
  if (opts.dryRun) return null;

  const status = getPlatformStatus();
  writeTo(`  Platform phase: ${status.phase}`);
  for (const c of status.components) {
    writeTo(`    ${c.status === 'Running' ? '✓' : '✗'} ${c.name}: ${c.status}`);
  }
  if (status.phase !== 'Ready' && status.phase !== 'Installing') {
    writeError('Installation completed but platform is not Ready.');
    ctx.progress('6/6', 'validate-install', 'failed', { phase: status.phase });
    if (isJson) {
      deps.writeTo(JSON.stringify({
        status: 'failed',
        phase: status.phase,
        domain: config.domain,
        components: status.components,
        errors: ['platform is not Ready'],
      }));
    }
    return 5;
  }
  ctx.progress('6/6', 'validate-install', 'complete', { phase: status.phase });

  // ── Step 6.5: --validate-l3 (T8.1, ADR D5) ──────────────────────
  // Optional release gate: 100-tenant smoke against the freshly installed
  // platform. Only runs when phase=Ready (no point hammering a broken
  // install). Failure → exit 5 (partial failure: install is up, capacity
  // assertions missed). Skipped silently when flag absent.
  if (opts.validateL3 && status.phase === 'Ready') {
    ctx.progress('6.5', 'validate-l3', 'running');
    writeTo('Step 6.5: L3 100-tenant smoke (--validate-l3)...');
    const l3 = spawnSync('go', [
      'test',
      '-tags=l3',
      '-timeout=30m',
      '-run', 'TestRealDeploy_L3RealisticWithChurn',
      './infra/tests/load',
    ], { stdio: isJson ? 'pipe' : 'inherit', env: process.env });
    if (l3.status !== 0) {
      writeError('  ✗ L3 smoke failed (DoD #20 miss)');
      ctx.progress('6.5', 'validate-l3', 'failed', { exit: l3.status ?? -1 });
      if (isJson) {
        deps.writeTo(JSON.stringify({
          status: 'failed',
          phase: 'l3-smoke',
          domain: config.domain,
          errors: ['L3 100-tenant smoke failed'],
        }));
      }
      return 5;
    }
    writeTo('  ✓ L3 smoke passed (100/100 tenants healthy)');
    ctx.progress('6.5', 'validate-l3', 'complete');
  } else if (opts.validateL3) {
    ctx.progress('6.5', 'validate-l3', 'skipped', { reason: `phase=${status.phase}` });
  }
  return null;
}

/** Final success summary (prose + JSON). Always returns 0. */
function renderInstallSuccess(ctx: InstallContext): number {
  const { deps, writeTo, config, environment, isJson } = ctx;
  writeTo('');
  writeTo('  ✓ LoopScale platform installed.');
  writeTo(`    Domain:    https://${config.domain}`);
  writeTo(`    API:       https://api.${config.domain}`);
  writeTo(`    Dashboard: https://app.${config.domain}`);
  if (isJson) {
    deps.writeTo(JSON.stringify({
      status: 'ready',
      domain: config.domain,
      endpoints: {
        api: `https://api.${config.domain}`,
        dashboard: `https://app.${config.domain}`,
      },
      profile: config.profile,
      provider: config.provider ?? 'standalone',
      environment,
      errors: [],
    }));
  }
  return 0;
}

/**
 * `loopscale platform install -f values.yaml [--profile <name>] [--provider <name>] [--dry-run]`
 *
 * Orchestrates the 6-step layered bootstrap (post-CHG-2026-04-28-LAYERED-BOOTSTRAP).
 * Each step is a focused helper that returns an exit code (failure) or null
 * (continue):
 *   1. Validate (config, cluster reachable OR --provider set)
 *   2. Preflight (helmfile installed, tokens valid if --provider)
 *   3. Infrastructure (CONDITIONAL — only with --provider) → pulumi up → outputs
 *   3.5 Restore tenant Secrets from a prior backup (ADR D2)
 *   4. Bootstrap (helmfile sync per cluster role, each health-gated)
 *   5. Wire (cross-cluster: register clusters, RBAC, wiring ConfigMap)
 *   6. Validate (smoke test, optional L3 100-tenant gate)
 */
export async function platformInstall(
  deps: PlatformDeps,
  optsOrFile: PlatformInstallOptions | string,
  legacyProfile?: string,
): Promise<number> {
  const ctx = resolveInstallContext(deps, optsOrFile, legacyProfile);
  if (typeof ctx === 'number') return ctx;

  const v1 = stepValidate(ctx);
  if (v1 !== null) return v1;

  const v2 = stepPreflight(ctx);
  if (v2 !== null) return v2;

  const infra = stepInfrastructure(ctx);
  if (typeof infra === 'number') return infra;
  const { extraEnv } = infra;

  const restore = await stepRestoreSecrets(ctx);
  if (restore !== null) return restore;

  const bootstrap = stepBootstrap(ctx, extraEnv);
  if (bootstrap !== null) return bootstrap;

  const wire = stepWire(ctx, extraEnv);
  if (wire !== null) return wire;

  const validate = stepValidateInstall(ctx);
  if (validate !== null) return validate;

  return renderInstallSuccess(ctx);
}

/**
 * `loopscale platform secrets backup [--output <file>]`
 *
 * CHG-2026-04-28-LAYERED-BOOTSTRAP iter 14 — manual on-demand backup of all
 * LoopScale-managed Secrets. Useful before destructive operations (pulumi destroy,
 * cluster recreation, password rotation). The `generate-secrets.sh` scripts
 * already auto-backup on every run, so this command is for ad-hoc safety.
 */
export async function platformSecretsBackup(
  deps: PlatformDeps,
  output?: string,
): Promise<number> {
  const { writeTo, writeError } = deps;

  const backupDir = `${process.env.HOME}/.loopscale/backups`;
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  const outFile = output ?? `${backupDir}/secrets-manual-${ts}.yaml`;

  writeTo(`Backing up LoopScale-managed Secrets to ${outFile}...`);

  const namespaces = ['loop-runtime-system', 'argo', 'external-secrets'];
  const merged: string[] = [];
  for (const ns of namespaces) {
    const r = spawnSync('kubectl', ['get', 'secret', '-n', ns, '-l', 'loopscale.io/managed-by!=,', '-o', 'yaml'], {
      encoding: 'utf-8',
    });
    if (r.status === 0 && r.stdout) {
      merged.push(`# Namespace: ${ns}\n---\n${r.stdout}`);
    }
  }

  if (merged.length === 0) {
    writeError('No LoopScale-managed Secrets found to back up.');
    return 1;
  }

  fs.writeFileSync(outFile, merged.join('\n'), { mode: 0o600 });
  writeTo(`  ✓ Backup saved (${merged.length} namespaces). Restore: loopscale platform secrets restore -f ${outFile}`);
  return 0;
}

/**
 * `loopscale platform secrets restore -f <backup-file>`
 *
 * CHG-2026-04-28-LAYERED-BOOTSTRAP iter 14 — restores LoopScale Secrets from a
 * previously-saved backup. Used after `pulumi destroy`, cluster recreation,
 * or accidental Secret deletion.
 */
export async function platformSecretsRestore(
  deps: PlatformDeps,
  backupFile: string,
): Promise<number> {
  const { writeTo, writeError } = deps;

  if (!fs.existsSync(backupFile)) {
    writeError(`Backup file not found: ${backupFile}`);
    return 1;
  }

  writeTo(`Restoring LoopScale Secrets from ${backupFile}...`);
  const r = spawnSync('kubectl', ['apply', '-f', backupFile], { stdio: 'inherit' });
  if (r.status !== 0) {
    writeError('  ✗ kubectl apply failed');
    return 3;
  }
  writeTo('  ✓ Secrets restored');
  return 0;
}

/**
 * `loopscale platform secrets list`
 *
 * Lists available Secret backups in ~/.loopscale/backups/.
 */
export async function platformSecretsList(deps: PlatformDeps): Promise<number> {
  const { writeTo } = deps;
  const backupDir = `${process.env.HOME}/.loopscale/backups`;
  if (!fs.existsSync(backupDir)) {
    writeTo('No backups directory found.');
    return 0;
  }
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => /secrets.*\.ya?ml$/.test(f))
    .map((f) => ({ name: f, mtime: fs.statSync(`${backupDir}/${f}`).mtime }))
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime());

  if (files.length === 0) {
    writeTo('No Secret backups found in ~/.loopscale/backups/.');
    return 0;
  }
  writeTo(`Found ${files.length} backup(s) in ${backupDir}:`);
  for (const f of files) {
    writeTo(`  ${f.mtime.toISOString()}  ${f.name}`);
  }
  return 0;
}

/**
 * `loopscale platform status [--json]`
 *
 * Exit codes:
 *   0  — Ready, no drift
 *   1  — not Ready (degraded, failed, not installed)
 *   5  — Ready but runtime diverged from Git (drift detected; ADR D3)
 */
export async function platformStatus(
  deps: PlatformDeps,
  opts: { json?: boolean } = {},
): Promise<number> {
  const { writeTo } = deps;
  const status = getPlatformStatus();
  const driftReport = detectDrift();
  const hasDrift = driftReport.drift.length > 0;

  if (opts.json) {
    writeTo(JSON.stringify({
      phase: status.phase,
      version: status.version,
      platformDefinitions: status.platformDefinitions,
      components: status.components,
      endpoints: status.endpoints,
      sync: {
        total: driftReport.total,
        synced: driftReport.synced,
        drift: driftReport.drift,
      },
    }));
  } else {
    writeTo('');
    writeTo(`  Phase: ${status.phase}`);
    if (status.version) writeTo(`  Version: ${status.version}`);
    writeTo(`  Platform definitions: ${status.platformDefinitions}`);
    writeTo('');
    writeTo('  Components:');
    for (const c of status.components) {
      const replicas = c.replicas ? ` (${c.replicas})` : '';
      writeTo(`    ${c.status === 'Running' ? '✓' : '✗'} ${c.name}${replicas}`);
    }
    if (driftReport.total > 0) {
      writeTo('');
      writeTo(`  Sync: ${driftReport.synced}/${driftReport.total} apps in sync`);
      if (hasDrift) {
        writeTo('  Drift detected:');
        for (const d of driftReport.drift.slice(0, 10)) {
          writeTo(`    ✗ ${d.name} (sync=${d.sync}, health=${d.health})`);
        }
        if (driftReport.drift.length > 10) {
          writeTo(`    ... +${driftReport.drift.length - 10} more`);
        }
      }
    }
    if (status.endpoints.api) {
      writeTo('');
      writeTo('  Endpoints:');
      writeTo(`    API:       ${status.endpoints.api}`);
      if (status.endpoints.dashboard) writeTo(`    Dashboard: ${status.endpoints.dashboard}`);
    }
  }

  if (status.phase !== 'Ready') return 1;
  if (hasDrift) return 5;
  return 0;
}

/**
 * `loopscale platform upgrade [-f values.yaml]`
 *
 * CHG-2026-04-28-LAYERED-BOOTSTRAP / T3.2 — upgrade is `helmfile sync` with
 * the latest chart versions from the helmfile. Idempotent — sync makes only
 * the changes that differ from the current cluster state.
 */
export async function platformUpgrade(
  deps: PlatformDeps,
  _version: string,
  valuesFile?: string,
): Promise<number> {
  const { writeTo, writeError } = deps;

  let config: PlatformConfig | undefined;
  if (valuesFile) {
    try {
      config = yaml.load(fs.readFileSync(valuesFile, 'utf-8')) as PlatformConfig;
    } catch {
      writeError(`Failed to read values file: ${valuesFile}`);
      return 1;
    }
  }
  const profile = config?.profile ?? 'minimal';
  const provider = config?.provider;
  const environment = !provider
    ? 'standalone'
    : profile === 'production'
      ? 'prod'
      : 'dev';
  const projectRoot = resolveProjectRoot();
  const clusterRoles: Array<'mgmt' | 'build' | 'runtime'> = provider
    ? ['build', 'mgmt', 'runtime']
    : ['mgmt'];

  writeTo(`Upgrading platform (env=${environment})...`);
  for (const role of clusterRoles) {
    writeTo(`  → helmfile ${role} sync`);
    const result = helmfileSync({
      filePath: resolveHelmfilePath(projectRoot, role),
      environment,
      streamOutput: true,
    });
    if (result.status !== 'success') {
      writeError(`  ✗ helmfile ${role} failed`);
      return 3;
    }
  }
  writeTo('  ✓ Upgrade complete');
  return 0;
}

/**
 * `loopscale platform uninstall`
 *
 * CHG-2026-04-28-LAYERED-BOOTSTRAP / T3.2 — uninstall is `helmfile destroy`
 * (reverse `needs:` order) for L2, plus optional `pulumi destroy` for L1
 * when --provider was used.
 */
export async function platformUninstall(deps: PlatformDeps, opts?: { provider?: string; deleteInfra?: boolean }): Promise<number> {
  const { writeTo, writeError } = deps;
  const projectRoot = resolveProjectRoot();
  const provider = opts?.provider;
  const environment = !provider ? 'standalone' : 'dev';
  const clusterRoles: Array<'mgmt' | 'build' | 'runtime'> = provider
    ? ['runtime', 'mgmt', 'build']
    : ['mgmt'];

  writeTo('Uninstalling LoopScale platform...');
  for (const role of clusterRoles) {
    writeTo(`  → helmfile ${role} destroy`);
    const result = helmfileDestroy({
      filePath: resolveHelmfilePath(projectRoot, role),
      environment,
      streamOutput: true,
    });
    if (result.status !== 'success') {
      writeError(`  ✗ helmfile ${role} destroy failed`);
      return 3;
    }
  }

  if (opts?.deleteInfra && provider) {
    writeTo('  → pulumi destroy (cloud infrastructure)');
    const pulumiCtx = {
      projectDir: resolvePulumiProjectDir(projectRoot),
      stack: environment,
      streamOutput: true,
    };
    const result = pulumiDestroy(pulumiCtx);
    if (result.status !== 'success') {
      writeError('  ✗ pulumi destroy failed');
      return 3;
    }
  }

  writeTo('  ✓ Uninstalled');
  return 0;
}
