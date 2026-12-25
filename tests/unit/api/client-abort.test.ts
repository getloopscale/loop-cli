// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import type * as ClientModule from '../../../src/api/client';

// The abort is process-wide, as a CLI process runs one command: each test loads its own copy.
function freshClient(): typeof ClientModule {
  let mod: typeof ClientModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../../src/api/client');
  });
  return mod as typeof ClientModule;
}

const busy = (): Response =>
  ({
    ok: false, status: 503, headers: new Headers({ 'Retry-After': '0' }),
    json: async () => ({ code: 'LOCK_TIMEOUT', message: 'busy' }),
  }) as Response;

// A command that gave up stops its requests (getloopscale/loop-runtime#1441). The command's
// timeout used to reject while the client kept repeating a 503 with Retry-After, so a promote
// printed its timeout, sent the POST again and then printed success.
describe('ApiClient after the command gives up', () => {
  it('sends nothing more once the pending requests are aborted', async () => {
    const { ApiClient, abortPendingRequests } = freshClient();
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls++;
      if (calls === 1) abortPendingRequests();
      return busy();
    };
    const client = new ApiClient({ baseURL: 'http://localhost:3001', token: null, fetchFn, maxRetries: 3 });

    await expect(client.post('/api/v1/projects/app/promote', {})).rejects.toThrow('gave up');
    expect(calls).toBe(1);
  });

  it('stops waiting for a repeat when the abort comes during the wait', async () => {
    const { ApiClient, abortPendingRequests } = freshClient();
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls++;
      setTimeout(abortPendingRequests, 10);
      return {
        ok: false, status: 503, headers: new Headers({ 'Retry-After': '30' }),
        json: async () => ({ code: 'LOCK_TIMEOUT', message: 'busy' }),
      } as Response;
    };
    const client = new ApiClient({ baseURL: 'http://localhost:3001', token: null, fetchFn, maxRetries: 3 });
    const started = Date.now();

    await expect(client.post('/api/v1/projects/app/promote', {})).rejects.toThrow('gave up');
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('passes the abort to the request in flight', async () => {
    const { ApiClient, abortPendingRequests } = freshClient();
    let seen: AbortSignal | undefined;
    const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
      seen = init?.signal ?? undefined;
      abortPendingRequests();
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({}) } as Response;
    };
    const client = new ApiClient({ baseURL: 'http://localhost:3001', token: null, fetchFn });

    await client.get('/api/v1/projects');
    expect(seen?.aborted).toBe(true);
  });
});
