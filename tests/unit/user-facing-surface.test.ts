// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// The CLI serves platform customers only (#99). Its help screens and failure
// hints must not send them to platform scripts, internal plans or cluster
// terms, and every command a hint names must exist.

import { describe, it, expect } from '@jest/globals';
import type { Command } from 'commander';
import { createProgram } from '../../src/index';
import { mapSyncFailureReason } from '../../src/commands/deploy-helpers';

const OPERATOR_TERMS = /helmfile|seed-local-user|infra\/|terraform|kubectl|\bcluster\b|namespace|\bpods?\b|cosign|self-hosted|\bplan T\d|\bM2\b|post-M2/i;

function collectHelp(cmd: Command, path: string[] = []): Array<{ path: string; help: string }> {
  const screens = [{ path: ['loopscale', ...path].join(' '), help: cmd.helpInformation() }];
  for (const sub of cmd.commands) {
    screens.push(...collectHelp(sub, [...path, sub.name()]));
  }
  return screens;
}

function commandExists(program: Command, words: string[]): boolean {
  let current: Command | undefined = program;
  for (const word of words) {
    current = current?.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (!current) return false;
    if (current.commands.length === 0) return true;
  }
  return current !== undefined;
}

// Reason codes the API sends on deploy.sync_failed; each maps to a hint.
const SYNC_FAILURE_REASONS = [
  'HEALTH_PROBE_FAILED', 'SYNC_TIMEOUT', 'IMAGE_PULL_FAILED', 'RESOURCE_QUOTA_EXCEEDED', 'CRASH_LOOP',
  'BUILD_DOCKERFILE_INVALID', 'BUILD_DEPENDENCY_FAILED', 'BUILD_SIGN_FAILED', 'BUILD_PUSH_FAILED',
  'BUILD_SBOM_FAILED', 'ACTIVATION_FAILED', 'POLICY_VIOLATION', 'INVALID_SPEC', 'INGRESS_NOT_READY',
  'TLS_CERT_PENDING', 'NETWORK_POLICY_BLOCKED', 'ANALYSIS_FAILED', 'POD_UNHEALTHY', 'USER_ABORTED',
  'ROLLOUT_ABORTED', 'PLAN_QUOTA_EXCEEDED', 'SECRET_SYNC_FAILED', 'SUPERSEDED', 'DELIVERY_FAILED',
  'DELIVERY_TIMEOUT', 'RELEASE_TIMEOUT', 'PROGRESS_DEADLINE_EXCEEDED',
];

describe('help screens speak to platform customers', () => {
  const screens = collectHelp(createProgram());

  it.each(screens.map((s) => [s.path, s.help]))('%s --help has no operator or internal-plan terms', (_path, help) => {
    expect(help).not.toMatch(OPERATOR_TERMS);
  });
});

describe('deploy failure hints', () => {
  const program = createProgram();

  it.each(SYNC_FAILURE_REASONS)('%s hint has no operator terms', (reason) => {
    expect(mapSyncFailureReason(reason, 'b-1')).not.toMatch(OPERATOR_TERMS);
  });

  it.each(SYNC_FAILURE_REASONS)('%s hint names only commands that exist', (reason) => {
    const hint = mapSyncFailureReason(reason, 'b-1');
    const named = [...hint.matchAll(/loopscale ([a-z]+(?: [a-z]+)?)/g)].map((m) => m[1].split(' '));
    for (const words of named) {
      expect({ command: words.join(' '), exists: commandExists(program, words) })
        .toEqual({ command: words.join(' '), exists: true });
    }
  });
});
