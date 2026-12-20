// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type { ProjectDeletion } from './project-delete';

/** How often the CLI asks for the progress of an accepted deletion. */
export const DELETION_POLL_INTERVAL_MS = 2000;

/** How long the CLI waits for an accepted deletion before it leaves it to the server. */
export const DELETION_WAIT_MS = 10 * 60 * 1000;

export interface DeletionFollowDeps {
  /** Reads a deletion from the status_url the API returned. */
  getDeletion: (statusUrl: string) => Promise<ProjectDeletion>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Told each new error of a step the server is retrying. */
  onRetry: (deletion: ProjectDeletion) => void;
}

export type DeletionOutcome =
  | { kind: 'deleted'; deletion: ProjectDeletion }
  | { kind: 'still_deleting'; deletion: ProjectDeletion }
  | { kind: 'status_unavailable'; deletion: ProjectDeletion; error: unknown };

export function isProjectDeletion(result: unknown): result is ProjectDeletion {
  return typeof result === 'object' && result !== null && typeof (result as ProjectDeletion).status_url === 'string';
}

/**
 * Reads an accepted deletion (loop-runtime#1011, #1031) every DELETION_POLL_INTERVAL_MS until
 * the server reports it deleted, for at most DELETION_WAIT_MS. Stopping early does not stop the
 * deletion: the server keeps going, and a repeated DELETE answers the same deletion.
 */
export async function followDeletion(deps: DeletionFollowDeps, accepted: ProjectDeletion): Promise<DeletionOutcome> {
  const deadline = deps.now() + DELETION_WAIT_MS;
  let deletion = accepted;
  let shownError = '';
  while (deletion.state !== 'deleted') {
    if (deletion.last_error && deletion.last_error !== shownError) {
      shownError = deletion.last_error;
      deps.onRetry(deletion);
    }
    if (deps.now() >= deadline) {
      return { kind: 'still_deleting', deletion };
    }
    await deps.sleep(DELETION_POLL_INTERVAL_MS);
    try {
      deletion = await deps.getDeletion(deletion.status_url);
    } catch (error: unknown) {
      return { kind: 'status_unavailable', deletion, error };
    }
  }
  return { kind: 'deleted', deletion };
}

/** The deletion's status URL, absolute against the API base when it is a path. */
export function absoluteStatusUrl(deletion: ProjectDeletion, apiUrl: string): string {
  try {
    return new URL(deletion.status_url, apiUrl).toString();
  } catch {
    return deletion.status_url;
  }
}
