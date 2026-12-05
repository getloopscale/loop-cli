// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import {
  DeployRenderer,
  DeployRendererOptions,
  DeployEvent,
  DeployResult,
  formatDeployTotal,
} from '../../../src/output/deploy-renderer';

function createRenderer(overrides: Partial<DeployRendererOptions> = {}): DeployRenderer {
  return new DeployRenderer({
    isCI: false,
    isJSON: false,
    isTTY: true,
    ...overrides,
  });
}

function makeDeployResult(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    deploy_id: 'd-8f3a',
    status: 'success',
    duration_seconds: 97,
    apps: [
      { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
      { name: 'web', status: 'deployed', url: 'https://web.example.com', build_duration_seconds: 52 },
    ],
    ...overrides,
  };
}

const FORBIDDEN_TERMS = [
  'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD',
  'tenant_id', 'advisory lock', 'pg_advisory', 'Gitea',
  'MinIO', 'kubebuilder', 'envtest', 'Kaniko',
];

describe('DeployRenderer', () => {
  describe('TTY mode', () => {
    it('should render building event with spinner character', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'build.started',
        data: { app: 'api' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('Building api');
    });

    it('should render complete event with checkmark and duration', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'build.completed',
        data: { app: 'api', duration_seconds: 45 },
      });

      expect(output).toBeDefined();
      expect(output).toContain('api');
      expect(output).toContain('45s');
      expect(output).toMatch(/✓/);
    });

    it('should render failed event with X mark and error message', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'build.failed',
        data: { app: 'api', error: 'compilation error' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('api');
      expect(output).toContain('compilation error');
      expect(output).toMatch(/✗/);
    });

    it('should display URLs on success result', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });
      const result = makeDeployResult();

      const output = renderer.renderResult(result);

      expect(output).toContain('https://api.example.com');
      expect(output).toContain('https://web.example.com');
      expect(output).toContain('api');
      expect(output).toContain('web');
    });

    it('should show "(no URL — background worker)" for worker apps without URL', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });
      const result = makeDeployResult({
        apps: [
          { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
          { name: 'worker', status: 'deployed', build_duration_seconds: 30 },
        ],
      });

      const output = renderer.renderResult(result);

      expect(output).toContain('(no URL — background worker)');
      expect(output).toContain('worker');
    });

    it('should render per-app building lines when apps[] present in build.started (F-01)', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'build.started',
        data: { apps: ['api', 'web', 'worker'] },
      });

      expect(output).toBeDefined();
      expect(output).toContain('Building api');
      expect(output).toContain('Building web');
      expect(output).toContain('Building worker');
    });

    it('should render deploy.delivering event (MEET-012)', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'deploy.delivering',
        data: { deploy_id: 'd-abc1', status: 'delivering' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('Deploying');
    });

    it('should render deploy.verifying event (MEET-012)', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'deploy.verifying',
        data: { deploy_id: 'd-abc1', status: 'verifying', app: 'api' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('Verifying');
    });

    it('should render deploy.live event (MEET-012)', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'deploy.live',
        data: { app: 'api', url: 'https://api.example.com' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('live');
      expect(output).toContain('api');
    });

    it('should render health check event', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'health.checking',
        data: { app: 'api' },
      });

      expect(output).toBeDefined();
      expect(output).toContain('health');
    });

    it('should render health check complete event with duration', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const output = renderer.onEvent({
        type: 'health.passed',
        data: { app: 'api', duration_seconds: 8 },
      });

      expect(output).toBeDefined();
      expect(output).toContain('8s');
      expect(output).toMatch(/✓/);
    });
  });

  describe('CI mode', () => {
    it('should render building event as plain text with [build] prefix', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'build.started',
        data: { app: 'api' },
      });

      expect(output).toBe('[build] api: building...');
    });

    it('should render per-app building lines in CI mode when apps[] present (F-01)', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'build.started',
        data: { apps: ['api', 'gateway'] },
      });

      expect(output).toBeDefined();
      expect(output).toContain('[build] api: building...');
      expect(output).toContain('[build] gateway: building...');
    });

    it('should render build complete with duration and [build] prefix', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'build.completed',
        data: { app: 'api', duration_seconds: 45 },
      });

      expect(output).toBe('[build] api: complete [45s]');
    });

    it('should render deploy.delivering event in CI mode (MEET-012)', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'deploy.delivering',
        data: { deploy_id: 'd-abc1', status: 'delivering' },
      });

      expect(output).toContain('[deploy]');
      expect(output).toContain('delivering');
    });

    it('should render deploy.verifying event in CI mode (MEET-012)', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'deploy.verifying',
        data: { deploy_id: 'd-abc1', status: 'verifying', app: 'api' },
      });

      expect(output).toContain('[deploy]');
      expect(output).toContain('verifying');
    });

    it('should render deploy.live event in CI mode (MEET-012)', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'deploy.live',
        data: { app: 'api', url: 'https://api.example.com' },
      });

      expect(output).toContain('[deploy]');
      expect(output).toContain('live');
    });

    it('should render deployed event with URL and [deploy] prefix', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'deploy.app_live',
        data: { app: 'api', url: 'https://api.example.com' },
      });

      expect(output).toBe('[deploy] api: deployed https://api.example.com');
    });

    it('should not contain colors, emojis, or spinner characters', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const events: DeployEvent[] = [
        { type: 'build.started', data: { app: 'api' } },
        { type: 'build.completed', data: { app: 'api', duration_seconds: 45 } },
        { type: 'build.failed', data: { app: 'web', error: 'timeout' } },
        { type: 'deploy.app_live', data: { app: 'api', url: 'https://api.example.com' } },
        { type: 'health.checking', data: { app: 'api' } },
        { type: 'health.passed', data: { app: 'api', duration_seconds: 8 } },
      ];

      const spinnerChars = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
      const emojiPattern = /[\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;
      const ansiPattern = /\x1b\[/;

      for (const event of events) {
        const output = renderer.onEvent(event);
        if (output) {
          for (const sc of spinnerChars) {
            expect(output).not.toContain(sc);
          }
          expect(output).not.toMatch(emojiPattern);
          expect(output).not.toMatch(ansiPattern);
        }
      }

      const result = makeDeployResult();
      const resultOutput = renderer.renderResult(result);
      for (const sc of spinnerChars) {
        expect(resultOutput).not.toContain(sc);
      }
      expect(resultOutput).not.toMatch(emojiPattern);
      expect(resultOutput).not.toMatch(ansiPattern);
    });

    it('should render worker apps with "(no URL — background worker)" in CI mode', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });
      const result = makeDeployResult({
        apps: [
          { name: 'api', status: 'deployed', url: 'https://api.example.com', build_duration_seconds: 45 },
          { name: 'worker', status: 'deployed', build_duration_seconds: 30 },
        ],
      });

      const output = renderer.renderResult(result);

      expect(output).toContain('(no URL — background worker)');
    });
  });

  describe('JSON mode', () => {
    it('should suppress intermediate event output in JSON mode', () => {
      const renderer = createRenderer({ isJSON: true, isCI: false, isTTY: false });

      const output = renderer.onEvent({
        type: 'build.started',
        data: { app: 'api' },
      });

      expect(output).toBeNull();
    });
  });

  describe('no internal terms (Rule 3)', () => {
    it('should not contain forbidden internal terms in TTY output', () => {
      const renderer = createRenderer({ isTTY: true, isCI: false, isJSON: false });

      const events: DeployEvent[] = [
        { type: 'build.started', data: { app: 'api' } },
        { type: 'build.completed', data: { app: 'api', duration_seconds: 45 } },
        { type: 'build.failed', data: { app: 'web', error: 'timeout' } },
        { type: 'deploy.app_live', data: { app: 'api', url: 'https://api.example.com' } },
        { type: 'health.checking', data: { app: 'api' } },
        { type: 'health.passed', data: { app: 'api', duration_seconds: 8 } },
      ];

      const allOutputs: string[] = [];
      for (const event of events) {
        const output = renderer.onEvent(event);
        if (output) allOutputs.push(output);
      }

      const result = makeDeployResult();
      allOutputs.push(renderer.renderResult(result));

      const combined = allOutputs.join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(combined).not.toContain(term);
      }
    });

    it('should not contain forbidden internal terms in CI output', () => {
      const renderer = createRenderer({ isCI: true, isJSON: false, isTTY: false });

      const events: DeployEvent[] = [
        { type: 'build.started', data: { app: 'api' } },
        { type: 'build.completed', data: { app: 'api', duration_seconds: 45 } },
        { type: 'build.failed', data: { app: 'web', error: 'timeout' } },
        { type: 'deploy.app_live', data: { app: 'api', url: 'https://api.example.com' } },
      ];

      const allOutputs: string[] = [];
      for (const event of events) {
        const output = renderer.onEvent(event);
        if (output) allOutputs.push(output);
      }

      const result = makeDeployResult();
      allOutputs.push(renderer.renderResult(result));

      const combined = allOutputs.join(' ');
      for (const term of FORBIDDEN_TERMS) {
        expect(combined).not.toContain(term);
      }
    });

    // JSON output is tested in deploy.test.ts where the inline JSON rendering happens
  });

  // Red Team loop-console#84 regression-protectors. The CLI summary
  // line "Deploy completed in Xs" was rendering only `duration_seconds`
  // (post-build phase), undercounting by ~7x when build took 718s and
  // verify took 104s. formatDeployTotal surfaces the build duration
  // when known and humanizes >= 60s into "Xm Ys".
  describe('Red Team loop-console#84 — formatDeployTotal', () => {
    it('renders the verbatim Red Team observation correctly (build 718s + verify 104s)', () => {
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 104,
        apps: [
          { name: 'web', status: 'success', url: 'https://x', build_duration_seconds: 718 },
        ],
      };
      // build dominates: total = 104 + 718 = 822s = 13m 42s; build = 11m 58s.
      expect(formatDeployTotal(result)).toBe('13m 42s (build 11m 58s)');
    });

    it('falls back to post-build duration when no build_duration_seconds reported (legacy shape)', () => {
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 42,
        apps: [{ name: 'web', status: 'success', url: 'https://x' }],
      };
      expect(formatDeployTotal(result)).toBe('42s');
    });

    it('uses the MAX build_duration_seconds across parallel apps (builds run in parallel — sum would double-count)', () => {
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 10,
        apps: [
          { name: 'web', status: 'success', build_duration_seconds: 120 },
          { name: 'api', status: 'success', build_duration_seconds: 200 },
        ],
      };
      // total = 10 + max(120, 200) = 210s = 3m 30s; build = 3m 20s.
      expect(formatDeployTotal(result)).toBe('3m 30s (build 3m 20s)');
    });

    it('TTY summary line surfaces the build-aware total (NOT just duration_seconds)', () => {
      const renderer = createRenderer();
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 104,
        apps: [
          { name: 'web', status: 'success', url: 'https://x', build_duration_seconds: 718 },
        ],
      };
      const out = renderer.renderResult(result);
      expect(out).toContain('Deploy completed in 13m 42s (build 11m 58s)');
      // Defensive: must NOT regress to the misleading short-form.
      expect(out).not.toContain('Deploy completed in 104s');
    });

    it('CI summary line surfaces the build-aware total', () => {
      const renderer = createRenderer({ isCI: true });
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 104,
        apps: [
          { name: 'web', status: 'success', url: 'https://x', build_duration_seconds: 718 },
        ],
      };
      const out = renderer.renderResult(result);
      expect(out).toContain('Deploy completed in 13m 42s (build 11m 58s)');
      expect(out).not.toContain('Deploy completed in 104s');
    });
  });

  // The engine reports only the post-build phase in duration_seconds and, today, no build
  // duration per app. A deploy that took three minutes then read "Deploy completed in 9s".
  describe('deploy total without a build duration from the server', () => {
    it('shows the time the command waited when it is longer than the reported phase', () => {
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 9,
        elapsed_seconds: 194,
        apps: [{ name: 'app', status: 'deployed', url: 'https://x' }],
      };
      expect(formatDeployTotal(result)).toBe('3m 14s');
    });

    it('keeps the server figures when an app reports its build duration', () => {
      const result: DeployResult = {
        deploy_id: 'd-1',
        status: 'success',
        duration_seconds: 97,
        elapsed_seconds: 3,
        apps: [{ name: 'api', status: 'deployed', url: 'https://x', build_duration_seconds: 45 }],
      };
      expect(formatDeployTotal(result)).toBe('2m 22s (build 45s)');
    });
  });
});
