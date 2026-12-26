// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// One Idempotency-Key per deploy intent (#126): not tied to the clock, bound to the whole
// body, and replayed by a deploy that follows a lost answer.

import { ApiError, ApiUnreachableError } from '../../../src/api/client';
import type { BuildRequestBody } from '../../../src/commands/build-request';
import { submitBuildIdempotently, type BuildKeyStore } from '../../../src/commands/build-submit';

const API = 'https://api.test';

function body(overrides: Partial<BuildRequestBody> = {}): BuildRequestBody {
  return {
    project_id: 'hello',
    environment: 'production',
    commit_sha: 'ch-abc',
    apps: [{ name: 'web', type: 'server', port: 8080 }],
    ...overrides,
  };
}

function memoryStore(): BuildKeyStore & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    get: (h) => entries.get(h),
    put: (h, k) => { entries.set(h, k); },
    delete: (h) => { entries.delete(h); },
  };
}

function keys(): () => string {
  let n = 0;
  return () => `key-${++n}`;
}

const lost = (): Error => new ApiUnreachableError(API, new TypeError('fetch failed'));

describe('submitBuildIdempotently', () => {
  it('saves a random key before posting and sends it as Idempotency-Key', async () => {
    const store = memoryStore();
    const post = jest.fn(async (_b: BuildRequestBody, key: string) => {
      expect([...store.entries.values()]).toEqual([key]);
      return { build_id: 'b1' };
    });
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey: keys() });
    expect(post).toHaveBeenCalledWith(body(), 'key-1');
  });

  it('reuses the key of an unanswered submission of the same body after the minute changes', async () => {
    const store = memoryStore();
    const randomKey = keys();
    let now = Date.UTC(2026, 11, 21, 12, 0, 59);
    const sent: string[] = [];
    const failing = jest.fn(async (_b: BuildRequestBody, key: string) => { sent.push(key); throw lost(); });
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post: failing, store, randomKey, now: () => now }))
      .rejects.toThrow('fetch failed');
    now += 2_000;
    const ok = jest.fn(async (_b: BuildRequestBody, key: string) => { sent.push(key); return { build_id: 'b1' }; });
    await submitBuildIdempotently({ apiUrl: API, body: body(), post: ok, store, randomKey, now: () => now });
    expect(sent).toEqual(['key-1', 'key-1']);
  });

  it('keeps the key after a network failure and replays it on the next submission', async () => {
    const store = memoryStore();
    const randomKey = keys();
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post: async () => { throw lost(); }, store, randomKey }))
      .rejects.toBeInstanceOf(ApiUnreachableError);
    expect(store.entries.size).toBe(1);
    const post = jest.fn().mockResolvedValue({ build_id: 'b1' });
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey });
    expect(post).toHaveBeenCalledWith(body(), 'key-1');
  });

  it.each([502, 503, 504, 429, 408])('keeps the key after a %i', async (status) => {
    const store = memoryStore();
    const post = async (): Promise<never> => { throw new ApiError('busy', 3, status, 'X'); };
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey: keys() })).rejects.toThrow('busy');
    expect(store.entries.size).toBe(1);
  });

  it('keeps the key when the command gave up and aborted the request', async () => {
    const store = memoryStore();
    const post = async (): Promise<never> => { throw new Error('The command gave up waiting for the API.'); };
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey: keys() })).rejects.toThrow();
    expect(store.entries.size).toBe(1);
  });

  it('forgets the key after a successful submission, so a later deploy of the same body gets a new key', async () => {
    const store = memoryStore();
    const randomKey = keys();
    const post = jest.fn().mockResolvedValue({ build_id: 'b1' });
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey });
    expect(store.entries.size).toBe(0);
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey });
    expect(post.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-2']);
  });

  it.each([400, 401, 402, 409, 422])('forgets the key after a %i refusal', async (status) => {
    const store = memoryStore();
    const post = async (): Promise<never> => { throw new ApiError('no', 3, status, 'X'); };
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post, store, randomKey: keys() })).rejects.toThrow('no');
    expect(store.entries.size).toBe(0);
  });

  it('gives a body with no_cache a different key than the same body without it', async () => {
    const store = memoryStore();
    const randomKey = keys();
    const fail = async (): Promise<never> => { throw lost(); };
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post: fail, store, randomKey })).rejects.toThrow();
    const post = jest.fn().mockResolvedValue({ build_id: 'b2' });
    await submitBuildIdempotently({ apiUrl: API, body: body({ no_cache: true }), post, store, randomKey });
    expect(post).toHaveBeenCalledWith(body({ no_cache: true }), 'key-2');
  });

  it('gives the same body sent to another API a different key', async () => {
    const store = memoryStore();
    const randomKey = keys();
    await expect(submitBuildIdempotently({ apiUrl: API, body: body(), post: async () => { throw lost(); }, store, randomKey }))
      .rejects.toThrow();
    const post = jest.fn().mockResolvedValue({ build_id: 'b2' });
    await submitBuildIdempotently({ apiUrl: 'https://other.test', body: body(), post, store, randomKey });
    expect(post).toHaveBeenCalledWith(body(), 'key-2');
  });

  it('still submits with a key when the store cannot be read or written', async () => {
    const broken: BuildKeyStore = {
      get: () => { throw new Error('EACCES'); },
      put: () => { throw new Error('EACCES'); },
      delete: () => { throw new Error('EACCES'); },
    };
    const post = jest.fn().mockResolvedValue({ build_id: 'b1' });
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store: broken, randomKey: keys() });
    expect(post).toHaveBeenCalledWith(body(), 'key-1');
  });

  it('uses a random UUID by default', async () => {
    const post = jest.fn().mockResolvedValue({});
    await submitBuildIdempotently({ apiUrl: API, body: body(), post, store: memoryStore() });
    expect(post.mock.calls[0][1]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
