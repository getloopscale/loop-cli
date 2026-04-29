// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors

import { execSync } from 'child_process';
import { PlatformConfig, PlatformStatus, ComponentStatus } from './types';
import { BootstrapTokens } from './bootstrap';
import { installOrUpgrade, uninstall, test as helmTest, releaseExists } from './helm';

/**
 * OCI registry for LoopScale Helm charts.
 */
const CHART_REGISTRY = 'oci://registry.digitalocean.com/loop-runtime-system/helm';
const CHART_VERSION = '0.2.0';
// CHG-2026-04-25-E2E: the EnvironmentController copies a pull secret named
// EXACTLY `loop-runtime-system` from the `loop-runtime-system` namespace into each tenant
// runtime namespace (operators/internal/controller/environment_rbac.go).
// Using a different name here breaks image pulls in tenant namespaces with
// "FailedToRetrieveImagePullSecret" → ImagePullBackOff, blocking deploys
// with no actionable hint. Keep this in sync with the operator constant.
const IMAGE_PULL_SECRET_NAME = 'loop-runtime-system';

/**
 * For E2E smoke testing of in-flight chart changes that haven't been
 * published yet, set LOOPSCALE_LOCAL_CHARTS=/path/to/loopscale/charts. The installer
 * will resolve loopscale-platform / loopscale-crds from that path instead of pulling
 * from OCI. This is ONLY for development; production installs always use
 * OCI for reproducibility.
 */
function chartRef(name: string): { chart: string; version?: string } {
  const localPath = process.env.LOOPSCALE_LOCAL_CHARTS;
  if (localPath) {
    return { chart: `${localPath}/${name}` };
  }
  return { chart: `${CHART_REGISTRY}/${name}`, version: CHART_VERSION };
}

/**
 * Ensure DOCR imagePullSecret exists in the target namespace.
 * Uses doctl to generate a docker config, or falls back to existing docker config.
 */
export function ensureImagePullSecret(namespace: string, log: (msg: string) => void): void {
  try {
    // Check if secret already exists
    execSync(`kubectl get secret ${IMAGE_PULL_SECRET_NAME} -n ${namespace}`, {
      stdio: 'pipe', timeout: 5_000,
    });
    log(`  ✓ Image pull secret exists`);
    return;
  } catch {
    // Secret doesn't exist — create it
  }

  // Try doctl registry login first (refreshes docker config).
  // CHG-2026-04-25-E2E: 1h TTL was insufficient — long builds (>1h
  // wall clock, e.g. cold buildkit + many apps) outlived the token and
  // failed mid-pipeline with `401 Unauthorized` on subsequent steps.
  // 24h is enough for any single deploy; the token rotates each install.
  try {
    execSync('doctl registry login --expiry-seconds 86400', { stdio: 'pipe', timeout: 30_000 });
  } catch {
    // doctl may not be available — try with existing docker config
  }

  // Find docker config
  const home = process.env.HOME || '/root';
  const dockerConfigPaths = [
    `${home}/.docker/config.json`,
    '/root/.docker/config.json',
  ];

  let dockerConfig = '';
  for (const p of dockerConfigPaths) {
    try {
      execSync(`test -f ${p}`, { stdio: 'pipe' });
      dockerConfig = p;
      break;
    } catch {
      continue;
    }
  }

  if (dockerConfig) {
    // Create from docker config file
    execSync(
      `kubectl create secret generic ${IMAGE_PULL_SECRET_NAME} ` +
      `--namespace ${namespace} ` +
      `--from-file=.dockerconfigjson=${dockerConfig} ` +
      `--type=kubernetes.io/dockerconfigjson ` +
      `--dry-run=client -o yaml | kubectl apply -f -`,
      { stdio: 'pipe', timeout: 10_000 },
    );
    log(`  ✓ Image pull secret created from docker config`);
  } else {
    log(`  ⚠ No docker config found — pods may fail to pull images`);
    log(`    Run: doctl registry login && loopscale platform install ...`);
  }
}

/**
 * Install LoopScale CRDs (lifecycle independent, installed first).
 */
export function installCRDs(log: (msg: string) => void): void {
  log('  Installing CRDs...');
  const { chart, version } = chartRef('loopscale-crds');
  installOrUpgrade({
    name: 'loopscale-crds',
    chart,
    version: version || '',
    namespace: 'loop-runtime-system',
    createNamespace: true,
    wait: true,
    timeout: '2m',
  });

  // Verify CRD count
  try {
    const crds = execSync('kubectl get crd -o name 2>/dev/null | grep loopscale.io | wc -l', {
      encoding: 'utf-8',
    }).trim();
    log(`  ✓ ${crds} LoopScale CRDs installed`);
  } catch {
    log('  ✓ CRDs installed');
  }
}

/**
 * Compute env-var overrides for the build-time image tags that the
 * loopscale-api Go binary defaults to. See Fix 8 comment in buildPlatformValues.
 *
 * Customer may set `config.images.packsRunner` and/or
 * `config.images.cosignSigner` (full image ref including tag). Otherwise
 * we fall back to tags that are known to exist in the DOCR as of v0.2.0.
 * When the publish pipeline is fixed to emit `v0.1.0` (or current version)
 * for both images, this function becomes a no-op.
 */
function imageTagOverrides(config: PlatformConfig): Record<string, string> {
  const out: Record<string, string> = {};
  const imgCfg = (config as { images?: { packsRunner?: string; cosignSigner?: string } }).images;

  const packs = imgCfg?.packsRunner
    || 'registry.digitalocean.com/loop-runtime-system/loopscale-packs-runner:20260424';
  const cosign = imgCfg?.cosignSigner
    || 'registry.digitalocean.com/loop-runtime-system/loopscale-cosign-signer:dev';

  // These env vars are read by api/internal/argo/languages.go loopScalePacks() and
  // api/internal/argo/cosign.go loopScaleCosign() to override imageLoopPacks /
  // imageCosignSigner constants.
  out['loopscale-api.env.LOOPSCALE_PACKS_IMAGE'] = packs;
  out['loopscale-api.env.LOOPSCALE_COSIGN_IMAGE'] = cosign;
  out['loopscale-controller.env.LOOPSCALE_PACKS_IMAGE'] = packs;
  out['loopscale-controller.env.LOOPSCALE_COSIGN_IMAGE'] = cosign;
  return out;
}

/**
 * Build Helm values for the platform chart based on customer config + bootstrap tokens.
 *
 * This is the central function that wires all runtime configuration.
 * Every token, credential, and URL needed by every component is set here.
 */
function buildPlatformValues(
  config: PlatformConfig,
  tokens: BootstrapTokens,
): Record<string, unknown> {
  const values: Record<string, unknown> = {
    // ── Global ────────────────────────────────────────────────────────────
    'global.registry': 'registry.digitalocean.com/loop-runtime-system',
    'global.imagePullSecrets[0].name': IMAGE_PULL_SECRET_NAME,

    // CRDs installed separately — disable in umbrella
    'loopscale-crds.enabled': 'false',

    // Disable components that need external CRDs not yet available
    'loopscale-monitoring.enabled': 'false',
    'loopscale-admission-policies.enabled': 'false',

    // ── loopscale-api ──────────────────────────────────────────────────────────
    'loopscale-api.config.baseDomain': config.domain,
    'loopscale-api.config.giteaUrl': 'http://gitea-http.gitea.svc.cluster.local:3000',
    'loopscale-api.config.argocdUrl': 'http://argocd-server.argocd.svc.cluster.local:80',
    'loopscale-api.config.minioEndpoint': 'http://minio.loop-runtime-system.svc.cluster.local:9000',
    'loopscale-api.config.registryUrl': config.registry.endpoint,
    'loopscale-api.config.jwksUrl': 'http://ory-hydra-public.ory.svc.cluster.local:4444/.well-known/jwks.json',
    'loopscale-api.config.jwtIssuer': 'http://ory-hydra-public.ory.svc.cluster.local:4444/',
    'loopscale-api.config.argoNamespace': 'argo',
    'loopscale-api.config.argocdNamespace': 'argocd',
    // CHG-2026-04-25-E2E: LOOPSCALE_CLUSTER_ISSUER must match the issuer
    // provisioned by the installer (Step 5). Chart default is
    // `letsencrypt-prod` which doesn't exist in dev/local clusters,
    // causing every Certificate to get stuck on a non-existent issuer
    // → no TLS → ingress unreachable → release never goes ACTIVE.
    'loopscale-api.config.clusterIssuer': config.clusterIssuer
      || (config.profile === 'production' ? 'letsencrypt-prod' : 'loopscale-ca-issuer'),

    // API secrets (Helm creates the K8s Secret with these values)
    'loopscale-api.secrets.databaseUrl': config.database.url || 'postgres://loopscale:loopscale@postgresql.loop-runtime-system.svc:5432/loopscale?sslmode=disable',
    'loopscale-api.secrets.giteaToken': tokens.giteaToken,
    'loopscale-api.secrets.argocdToken': tokens.argocdPassword,
    'loopscale-api.secrets.minioAccessKey': tokens.minioAccessKey,
    'loopscale-api.secrets.minioSecretKey': tokens.minioSecretKey,
    'loopscale-api.secrets.argoCallbackSecret': tokens.argoCallbackSecret,
    // CHG-2026-04-25-E2E (Gap 2): bootstrap + service-auth secrets that the
    // chart now templates. Without bootstrapSecret, POST /internal/bootstrap
    // returns 401 and the install can't seed the first admin user.
    'loopscale-api.secrets.bootstrapSecret': tokens.bootstrapSecret,
    'loopscale-api.secrets.serviceAuthSecret': tokens.serviceAuthSecret,

    // ── loopscale-controller ───────────────────────────────────────────────────
    'loopscale-controller.config.baseDomain': config.domain,
    'loopscale-controller.config.giteaUrl': 'http://gitea-http.gitea.svc.cluster.local:3000',
    'loopscale-controller.config.argocdUrl': 'http://argocd-server.argocd.svc.cluster.local:80',
    'loopscale-controller.config.minioEndpoint': 'http://minio.loop-runtime-system.svc.cluster.local:9000',
    'loopscale-controller.config.registryUrl': config.registry.endpoint,
    'loopscale-controller.config.argoNamespace': 'argo',
    'loopscale-controller.config.argocdNamespace': 'argocd',
    // LOOPSCALE_CLUSTER_ISSUER: cert-manager ClusterIssuer for TLS. Customer can
    // override via config.clusterIssuer; default production "letsencrypt-prod"
    // assumes cert-manager is wired to Let's Encrypt. For self-signed or
    // internal-only installs, the installer provisions "loopscale-ca-issuer"
    // automatically (Step 5, profile=minimal). Chart v0.2.0 reads this as
    // an env var, not config — set both paths so either chart layout works.
    'loopscale-controller.config.clusterIssuer': config.clusterIssuer
      || (config.profile === 'production' ? 'letsencrypt-prod' : 'loopscale-ca-issuer'),
    'loopscale-controller.env.LOOPSCALE_CLUSTER_ISSUER': config.clusterIssuer
      || (config.profile === 'production' ? 'letsencrypt-prod' : 'loopscale-ca-issuer'),
    'loopscale-controller.secrets.databaseUrl': config.database.url || 'postgres://loopscale:loopscale@postgresql.loop-runtime-system.svc:5432/loopscale?sslmode=disable',
    'loopscale-controller.secrets.giteaToken': tokens.giteaToken,
    'loopscale-controller.secrets.argocdToken': tokens.argocdPassword,
    'loopscale-controller.secrets.minioAccessKey': tokens.minioAccessKey,
    'loopscale-controller.secrets.minioSecretKey': tokens.minioSecretKey,

    // ── loopscale-tenant-controller ────────────────────────────────────────────
    'loopscale-tenant-controller.config.giteaUrl': 'http://gitea-http.gitea.svc.cluster.local:3000',
    'loopscale-tenant-controller.config.baseDomain': config.domain,
    'loopscale-tenant-controller.config.argocdNamespace': 'argocd',
    'loopscale-tenant-controller.secrets.giteaToken': tokens.giteaToken,

    // ── loopscale-build-cwts ───────────────────────────────────────────────────
    // CWT templates reference loopscale-minio-credentials secret directly
    // (created separately by createMinioCredentialsSecret)
    'loopscale-build-cwts.minio.insecure': 'true',

    // Fix 8 (CHG-2026-04-24-INSTALLER-E2E): loopscale-packs-runner and
    // loopscale-cosign-signer image tags. The source-of-truth for the tag used
    // at runtime is the `loopscale-api` container (which renders the build
    // workflow) via env vars LOOPSCALE_PACKS_IMAGE / LOOPSCALE_COSIGN_IMAGE. Chart
    // v0.2.0 hardcodes tag v0.1.0 in the Go binary (api/internal/argo/
    // constants.go); the image publish pipeline tags differently
    // (loopscale-packs-runner currently only has date-stamped tags like
    // 20260424; loopscale-cosign-signer has "dev"). Until the publish pipeline
    // emits v0.1.0/v0.2.0 for both, let the installer inject the actual
    // tag via loopscale-api env. Customer overrides via values.yaml
    // images.packsRunner / images.cosignSigner.
    ...imageTagOverrides(config),

    // ── Network policies ──────────────────────────────────────────────────
    // Disable for initial install — cross-namespace egress requires known endpoints.
    // Can be enabled after all services are up via `loopscale platform upgrade`.
    'loopscale-api.networkPolicy.enabled': 'false',
    'loopscale-controller.networkPolicy.enabled': 'false',
    'loopscale-tenant-controller.networkPolicy.enabled': 'false',
  };

  // ── Kubeconfig (single-cluster mode) ──────────────────────────────────
  if (!config.clusters || config.clusters.mode === 'single') {
    values['loopscale-api.kubeconfig.build.existingConfigMap'] = 'loopscale-build-kubeconfig';
    values['loopscale-api.kubeconfig.runtime.existingConfigMap'] = 'loopscale-runtime-kubeconfig';
    values['loopscale-controller.kubeconfig.build.existingConfigMap'] = 'loopscale-build-kubeconfig';
    values['loopscale-tenant-controller.kubeconfig.build.existingConfigMap'] = 'loopscale-build-kubeconfig';
    values['loopscale-tenant-controller.kubeconfig.runtime.existingConfigMap'] = 'loopscale-runtime-kubeconfig';
  }

  // ── Profile-based sizing ──────────────────────────────────────────────
  if (config.profile === 'production') {
    values['loopscale-api.replicaCount'] = '2';
    values['loop-console.replicaCount'] = '2';
    values['loopscale-dashboard.replicaCount'] = '2';
    values['loopscale-api.networkPolicy.enabled'] = 'true';
    values['loopscale-controller.networkPolicy.enabled'] = 'true';
    values['loopscale-tenant-controller.networkPolicy.enabled'] = 'true';
  }

  return values;
}

/**
 * Install LoopScale platform components via umbrella chart.
 */
export function installPlatform(
  config: PlatformConfig,
  tokens: BootstrapTokens,
  log: (msg: string) => void,
): void {
  const values = buildPlatformValues(config, tokens);

  log('  Installing LoopScale platform...');
  const platformRef = chartRef('loopscale-platform');
  // CHG-2026-04-25-E2E: don't `--wait` for pods here. The Helm release
  // applies manifests in seconds; pod readiness then takes 60-120s for
  // leader election + DB connection pools to converge. Step 9 is the
  // dedicated wait-for-pods step (uses `kubectl wait` with longer timeout
  // and per-pod diagnostics on failure). Keeping --wait here just doubles
  // the time and makes failures less debuggable.
  installOrUpgrade({
    name: 'loopscale',
    chart: platformRef.chart,
    version: platformRef.version || '',
    namespace: 'loop-runtime-system',
    createNamespace: true,
    values,
    wait: false,
    timeout: '2m',
  });
  log('  ✓ LoopScale platform manifests applied (pod readiness awaited in Step 9)');
}

/**
 * Upgrade LoopScale platform to a new version.
 */
export function upgradePlatform(
  version: string,
  config: PlatformConfig,
  tokens: BootstrapTokens,
  log: (msg: string) => void,
): void {
  const values = buildPlatformValues(config, tokens);

  log(`  Upgrading to v${version}...`);

  // CRDs first
  installOrUpgrade({
    name: 'loopscale-crds',
    chart: `${CHART_REGISTRY}/loopscale-crds`,
    version: version,
    namespace: 'loop-runtime-system',
    wait: true,
    timeout: '2m',
  });

  // Platform
  installOrUpgrade({
    name: 'loopscale',
    chart: `${CHART_REGISTRY}/loopscale-platform`,
    version: version,
    namespace: 'loop-runtime-system',
    values,
    wait: true,
    timeout: '5m',
  });
  log(`  ✓ Upgraded to v${version}`);
}

/**
 * Uninstall LoopScale platform (preserves CRDs and data).
 */
export function uninstallPlatform(log: (msg: string) => void): void {
  log('  Removing LoopScale platform...');
  uninstall('loopscale', 'loop-runtime-system');
  log('  ✓ Platform removed (CRDs and data preserved)');
  log('  To remove CRDs: helm uninstall loopscale-crds -n loop-runtime-system');
}

/**
 * Run helm test hooks to validate installation.
 */
export function validateInstallation(log: (msg: string) => void): boolean {
  log('  Running health checks...');
  const ok = helmTest('loopscale', 'loop-runtime-system');
  if (ok) {
    log('  ✓ All health checks passed');
  } else {
    log('  ✗ Some health checks failed — run: helm test loopscale -n loop-runtime-system');
  }
  return ok;
}

/**
 * Wait for all pods in loop-runtime-system to be Ready.
 */
export function waitForPods(log: (msg: string) => void, timeoutSec = 180): boolean {
  log('  Waiting for pods...');
  const start = Date.now();
  const deadline = start + timeoutSec * 1000;

  while (Date.now() < deadline) {
    try {
      const output = execSync(
        'kubectl get pods -n loop-runtime-system -o jsonpath="{.items[*].status.conditions[?(@.type==\'Ready\')].status}"',
        { encoding: 'utf-8', timeout: 10_000 },
      ).trim();
      const statuses = output.split(' ').filter(Boolean);
      const allReady = statuses.length > 0 && statuses.every((s) => s === 'True');
      if (allReady) {
        const elapsed = Math.round((Date.now() - start) / 1000);
        log(`  ✓ All ${statuses.length} pods Ready (${elapsed}s)`);
        return true;
      }
    } catch {
      // kubectl may fail transiently
    }
    execSync('sleep 5');
  }

  // Show which pods aren't ready for debugging
  try {
    const notReady = execSync(
      `kubectl get pods -n loop-runtime-system --field-selector=status.phase!=Running --no-headers 2>/dev/null || true`,
      { encoding: 'utf-8', timeout: 5_000 },
    ).trim();
    if (notReady) {
      log(`  Pods not ready:\n${notReady}`);
    }
  } catch {
    // ignore
  }

  log('  ✗ Timeout waiting for pods');
  return false;
}

/**
 * Get current platform status.
 */
export function getPlatformStatus(): PlatformStatus {
  const components: ComponentStatus[] = [];

  // Check each LoopScale component — try both label conventions:
  // charts/ uses app.kubernetes.io/name, infra/helm/ uses app=<name>
  const loopScaleComponents = ['loopscale-api', 'tenant-controller', 'loopscale-controller', 'loop-console', 'loopscale-dashboard'];
  for (const name of loopScaleComponents) {
    try {
      // Try standard label first, then infra/helm label
      let output = '';
      try {
        output = execSync(
          `kubectl get deploy -n loop-runtime-system -l app.kubernetes.io/name=${name} -o jsonpath="{.items[0].status.readyReplicas}/{.items[0].spec.replicas}"`,
          { encoding: 'utf-8', timeout: 5_000 },
        ).trim();
      } catch {
        output = execSync(
          `kubectl get deploy -n loop-runtime-system -l app=${name} -o jsonpath="{.items[0].status.readyReplicas}/{.items[0].spec.replicas}"`,
          { encoding: 'utf-8', timeout: 5_000 },
        ).trim();
      }
      components.push({
        name,
        status: output.startsWith('0/') || !output ? 'Pending' : 'Running',
        replicas: output || '0/0',
      });
    } catch {
      components.push({ name, status: 'NotInstalled' });
    }
  }

  // CRD count
  let crdsInstalled = 0;
  try {
    crdsInstalled = parseInt(
      execSync('kubectl get crd -o name 2>/dev/null | grep loopscale.io | wc -l', { encoding: 'utf-8' }).trim(),
      10,
    );
  } catch {
    // ignore
  }

  // Determine phase — detect both umbrella helm release AND individual helmfile releases.
  // Helmfile installs releases individually (loopscale-api, tenant-controller, etc.), not as
  // a single umbrella release named "loopscale". Check if any component is detected as installed.
  const hasUmbrellaRelease = releaseExists('loopscale', 'loop-runtime-system');
  const hasHelmfileComponents = components.some((c) => c.status !== 'NotInstalled');
  const installed = hasUmbrellaRelease || hasHelmfileComponents;
  let phase: PlatformStatus['phase'] = 'NotInstalled';
  if (installed) {
    const allRunning = components.every((c) => c.status === 'Running');
    const anyFailed = components.some((c) => c.status === 'Failed');
    if (allRunning) phase = 'Ready';
    else if (anyFailed) phase = 'Failed';
    else phase = 'Degraded';
  }

  return {
    phase,
    version: CHART_VERSION,
    components,
    crdsInstalled,
    endpoints: {
      api: installed ? `https://api.${process.env.LOOPSCALE_DOMAIN || 'localhost'}` : undefined,
      dashboard: installed ? `https://cloud.${process.env.LOOPSCALE_DOMAIN || 'localhost'}` : undefined,
    },
  };
}
