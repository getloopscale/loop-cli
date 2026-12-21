// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export function getGitRoot(): string | null {
  try {
    return execSync('git rev-parse --show-toplevel', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  } catch {
    return null;
  }
}

/** Whether root holds a lockfile of npm, Yarn or pnpm. */
export function hasLockfile(root: string): boolean {
  return ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'].some((f) => fs.existsSync(path.join(root, f)));
}
