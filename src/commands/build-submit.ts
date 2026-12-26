// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { createHash, randomUUID } from 'crypto';
import { ApiError } from '../api/client';
import type { BuildRequestBody } from './build-request';

/** Where the keys of unanswered build submissions are kept; see PendingBuildKeys. */
export interface BuildKeyStore {
  get(hash: string, nowMs: number): string | undefined;
  put(hash: string, key: string, nowMs: number): void;
  delete(hash: string, nowMs: number): void;
}

export interface SubmitBuildIdempotentlyOptions<T> {
  /** The API the request goes to: the same body sent to another API is another deploy. */
  apiUrl: string;
  body: BuildRequestBody;
  /** Sends the body with the Idempotency-Key; the client repeats it with the same header. */
  post: (body: BuildRequestBody, idempotencyKey: string) => Promise<T>;
  store: BuildKeyStore;
  randomKey?: () => string;
  now?: () => number;
}

/** The hash a key is saved under: the API and the whole request body. */
export function buildRequestHash(apiUrl: string, body: BuildRequestBody): string {
  return createHash('sha256').update(apiUrl).update('\n').update(JSON.stringify(body)).digest('hex');
}

/**
 * Whether the API answered the submission for certain, so it did not start a build that a
 * later deploy should get back: a 4xx other than 408 or 429. After a lost answer, a timeout, a
 * 5xx or a 429 the build may exist, and the next deploy of the same request replays the key.
 */
function answeredForCertain(err: unknown): boolean {
  return err instanceof ApiError
    && err.statusCode >= 400 && err.statusCode < 500
    && err.statusCode !== 408 && err.statusCode !== 429;
}

/**
 * Submits a build with one Idempotency-Key per deploy intent (#126): a random key made once
 * and bound to the hash of the request, reused by every repeat of that request and by nothing
 * else. The key is saved before the request goes out and forgotten once the API answered, so
 * a deploy whose answer was lost sends it again and gets the build the first one started.
 */
export async function submitBuildIdempotently<T>(opts: SubmitBuildIdempotentlyOptions<T>): Promise<T> {
  const now = opts.now ?? Date.now;
  const hash = buildRequestHash(opts.apiUrl, opts.body);
  let key = safely(() => opts.store.get(hash, now()));
  if (!key) {
    key = (opts.randomKey ?? randomUUID)();
    const newKey = key;
    // A config directory that cannot be written keeps the key for this run only.
    safely(() => opts.store.put(hash, newKey, now()));
  }

  try {
    const result = await opts.post(opts.body, key);
    safely(() => opts.store.delete(hash, now()));
    return result;
  } catch (err) {
    if (answeredForCertain(err)) safely(() => opts.store.delete(hash, now()));
    throw err;
  }
}

function safely<R>(fn: () => R): R | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
