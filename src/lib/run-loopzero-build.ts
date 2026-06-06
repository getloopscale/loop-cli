// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors
//
// Plan v1.1 T2.2 (loopscale-cli-vercel-like-ux) — spawn `loopzero build` as
// a subprocess with ADR D7 hygiene defaults:
//   1. Timeout: AbortSignal.timeout(LOOPZERO_BUILD_TIMEOUT_MS ?? 600000)
//   2. CI=true + LOOPZERO_NON_INTERACTIVE=1 env
//   3. SIGTERM → 1s grace → SIGKILL escalation
// Plus EC-5: spawn ENOENT → rethrow as LoopZeroBinaryNotFoundError.

import { spawn } from 'child_process';
import { ApiError } from '../api/client';
import { LoopZeroBinaryNotFoundError } from './resolve-loopzero-bin';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const SIGTERM_GRACE_MS = 1000;
const STDERR_TAIL_LENGTH = 500;

export interface RunLoopZeroBuildOpts {
  loopzeroBin: string;
  cwd: string;
  target?: string;
  /** Caller-provided cancellation signal. Combined with the default timeout. */
  signal?: AbortSignal;
  /** Override the default 10-min timeout (also overridable via env var). */
  timeoutMs?: number;
}

/**
 * Subprocess failure carrying the loopzero exit code and a tail of stderr.
 * Extends ApiError so the existing handleError path in deploy-helpers routes
 * it through exitWithError uniformly.
 */
export class LoopZeroBuildError extends ApiError {
  constructor(message: string, code: string, cause?: unknown) {
    super(message, 1, 0, code, cause);
    this.name = 'LoopZeroBuildError';
  }
}

function resolveTimeout(opts: RunLoopZeroBuildOpts): number {
  if (typeof opts.timeoutMs === 'number') return opts.timeoutMs;
  const envValue = process.env.LOOPZERO_BUILD_TIMEOUT_MS;
  if (envValue !== undefined) {
    const parsed = parseInt(envValue, 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_TIMEOUT_MS;
}

function combineSignals(opts: RunLoopZeroBuildOpts): { signal: AbortSignal; timeoutHandle: NodeJS.Timeout; reasonRef: { value: 'timeout' | 'cancelled' | null } } {
  const ac = new AbortController();
  const reasonRef: { value: 'timeout' | 'cancelled' | null } = { value: null };
  const timeoutMs = resolveTimeout(opts);
  const timeoutHandle = setTimeout(() => {
    reasonRef.value = 'timeout';
    ac.abort();
  }, timeoutMs);
  if (opts.signal) {
    if (opts.signal.aborted) {
      reasonRef.value = 'cancelled';
      ac.abort();
    } else {
      opts.signal.addEventListener('abort', () => {
        reasonRef.value = 'cancelled';
        ac.abort();
      }, { once: true });
    }
  }
  return { signal: ac.signal, timeoutHandle, reasonRef };
}

/**
 * Spawn `loopzero build --target <target>` as a child process. Inherits stdio
 * for live progress; tails the last 500 chars of stderr for error messages.
 *
 * Throws LoopZeroBuildError on non-zero exit, timeout, or cancellation.
 * Throws LoopZeroBinaryNotFoundError on spawn ENOENT (EC-5 — binary
 * disappeared between resolution and spawn).
 */
export function runLoopZeroBuild(opts: RunLoopZeroBuildOpts): Promise<void> {
  const target = opts.target ?? 'loop-console';
  const { signal, timeoutHandle, reasonRef } = combineSignals(opts);

  return new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.loopzeroBin, ['build', '--target', target], {
        cwd: opts.cwd,
        // EC-3 absorbed (D7) — force non-interactive defaults so transitive
        // npm tools (husky, vite plugins, license dialogs) take the CI path.
        env: { ...process.env, CI: 'true', LOOPZERO_NON_INTERACTIVE: '1' },
        stdio: ['inherit', 'inherit', 'pipe'],
        // EC-7 absorbed — detached makes the child a process-group leader so
        // we can SIGTERM/SIGKILL the entire tree (including any sub-builds
        // it spawns) via process.kill(-pid, signal).
        detached: process.platform !== 'win32',
      });
    } catch (spawnErr) {
      clearTimeout(timeoutHandle);
      reject(new LoopZeroBuildError(
        `Failed to spawn loopzero at ${opts.loopzeroBin}: ${(spawnErr as Error).message}`,
        'LOOPZERO_SPAWN_FAILED',
        spawnErr,
      ));
      return;
    }

    let stderrTail = '';
    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        process.stderr.write(text);
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_LENGTH);
      });
    }

    let sigtermSent = false;
    let sigkillTimer: NodeJS.Timeout | null = null;
    const killTree = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        if (process.platform === 'win32') {
          child.kill(signal);
        } else {
          // Negative PID targets the entire process group (detached:true above).
          process.kill(-pid, signal);
        }
      } catch {
        // already dead / no permission
      }
    };
    const onAbort = (): void => {
      if (sigtermSent || child.exitCode !== null) return;
      sigtermSent = true;
      killTree('SIGTERM');
      // EC-7 — SIGTERM → 1s grace → SIGKILL escalation.
      sigkillTimer = setTimeout(() => {
        if (child.exitCode === null) {
          killTree('SIGKILL');
        }
      }, SIGTERM_GRACE_MS);
    };
    signal.addEventListener('abort', onAbort);

    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timeoutHandle);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      signal.removeEventListener('abort', onAbort);
      // EC-5 absorbed — ENOENT after a successful resolveLoopZeroBin means
      // the binary disappeared between resolution and spawn (likely a
      // concurrent `pnpm install`).
      if (err.code === 'ENOENT') {
        reject(new LoopZeroBinaryNotFoundError(
          `loopzero binary at ${opts.loopzeroBin} disappeared between resolution and spawn — likely a concurrent npm/pnpm install; re-run \`loopscale deploy\`.`,
        ));
        return;
      }
      reject(new LoopZeroBuildError(
        `loopzero subprocess error: ${err.message}`,
        'LOOPZERO_SPAWN_FAILED',
        err,
      ));
    });

    child.on('close', (code: number | null) => {
      clearTimeout(timeoutHandle);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      signal.removeEventListener('abort', onAbort);
      if (reasonRef.value === 'timeout') {
        const timeoutMs = resolveTimeout(opts);
        reject(new LoopZeroBuildError(
          `loopzero build exceeded ${timeoutMs} ms; re-run with LOOPZERO_BUILD_TIMEOUT_MS=<ms> to extend.`,
          'LOOPZERO_BUILD_TIMEOUT',
        ));
        return;
      }
      if (reasonRef.value === 'cancelled') {
        reject(new LoopZeroBuildError(
          'loopzero build cancelled.',
          'LOOPZERO_BUILD_CANCELLED',
        ));
        return;
      }
      if (code === 0) {
        resolve();
        return;
      }
      reject(new LoopZeroBuildError(
        `loopzero build failed with exit code ${code}.${stderrTail ? ` Last stderr: ${stderrTail}` : ''}`,
        'LOOPZERO_BUILD_FAILED',
      ));
    });
  });
}
