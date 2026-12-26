// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { ApiClient, ApiError, ApiUnreachableError } from '../../../src/api/client';
import { ApiUrlNotSetError } from '../../../src/config/constants';

function fakeFetch(
  status: number,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): ((url: string, init?: RequestInit) => Promise<Response>) & {
  lastUrl?: string;
  lastInit?: RequestInit;
} {
  const fn = async (url: string, init?: RequestInit) => {
    fn.lastUrl = url;
    fn.lastInit = init;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  };
  fn.lastUrl = undefined as string | undefined;
  fn.lastInit = undefined as RequestInit | undefined;
  return fn;
}

describe('ApiClient', () => {
  const baseURL = 'http://localhost:3001';

  describe('Authorization header', () => {
    it('should inject Bearer token in Authorization header', async () => {
      const fetchFn = fakeFetch(200, { ok: true });
      const client = new ApiClient({
        baseURL,
        token: 'ghp_test123',
        fetchFn,
      });

      await client.get('/health');
      const init = fetchFn.lastInit!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer ghp_test123');
    });

    it('should omit Authorization header when no token', async () => {
      const fetchFn = fakeFetch(200, { ok: true });
      const client = new ApiClient({
        baseURL,
        token: null,
        fetchFn,
      });

      await client.get('/health');
      const init = fetchFn.lastInit!;
      const headers = init.headers as Record<string, string>;
      expect(headers['Authorization']).toBeUndefined();
    });
  });

  describe('Correlation-ID header', () => {
    it('should inject Correlation-ID as UUID v4', async () => {
      const fetchFn = fakeFetch(200, { ok: true });
      const client = new ApiClient({
        baseURL,
        token: null,
        fetchFn,
      });

      await client.get('/health');
      const init = fetchFn.lastInit!;
      const headers = init.headers as Record<string, string>;
      const correlationId = headers['Correlation-ID'];
      expect(correlationId).toBeDefined();
      expect(correlationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    });
  });

  describe('base URL', () => {
    it('should use provided baseURL', async () => {
      const fetchFn = fakeFetch(200, {});
      const client = new ApiClient({
        baseURL: 'http://api.example.com',
        token: null,
        fetchFn,
      });

      await client.get('/tenants');
      expect(fetchFn.lastUrl).toBe('http://api.example.com/tenants');
    });

    it('refuses to build a client without LOOPSCALE_URL instead of using localhost (#92)', () => {
      const originalUrl = process.env.LOOPSCALE_URL;
      delete process.env.LOOPSCALE_URL;
      try {
        expect(() => new ApiClient({ fetchFn: fakeFetch(200) })).toThrow(ApiUrlNotSetError);
      } finally {
        if (originalUrl !== undefined) process.env.LOOPSCALE_URL = originalUrl;
      }
    });
  });

  describe('connection failures (#92)', () => {
    it('names the base URL it tried and keeps the network cause', async () => {
      const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
      const fetchFn = async (): Promise<Response> => { throw new TypeError('fetch failed', { cause: refused }); };
      const client = new ApiClient({ baseURL: 'http://127.0.0.1:1', fetchFn, maxRetries: 0 });

      const err = await client.get('/api/v1/projects').catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ApiUnreachableError);
      expect((err as Error).message).toBe(
        'Cannot reach the LoopScale API at http://127.0.0.1:1: fetch failed (connect ECONNREFUSED 127.0.0.1:1)',
      );
      expect((err as Error).cause).toBeInstanceOf(TypeError);
    });
  });

  describe('HTTP methods', () => {
    it('get() should use GET method', async () => {
      const fetchFn = fakeFetch(200, { data: 'test' });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      const result = await client.get('/tenants');
      expect(fetchFn.lastInit!.method).toBe('GET');
      expect(result).toEqual({ data: 'test' });
    });

    it('post() should use POST method with body', async () => {
      const fetchFn = fakeFetch(201, { id: 't-1234' });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      const result = await client.post('/tenants', { name: 'acme' });
      const init = fetchFn.lastInit!;
      const headers = init.headers as Record<string, string>;
      expect(init.method).toBe('POST');
      expect(headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(init.body as string)).toEqual({ name: 'acme' });
      expect(result).toEqual({ id: 't-1234' });
    });

    it('del() should use DELETE method', async () => {
      const fetchFn = fakeFetch(204);
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      await client.del('/tenants/t-1234');
      expect(fetchFn.lastInit!.method).toBe('DELETE');
    });
  });

  describe('HTTP error → exit code mapping', () => {
    it('401 → exit code 4 (uses server message when present, generic fallback otherwise)', async () => {
      // With body.error → server message used. Server-side 401 emits a generic
      // "unauthorized" but real responses (Hydra/Kratos auth chain) usually
      // include actionable details — the CLI must surface them.
      const fetchFn = fakeFetch(401, { error: 'unauthorized' });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.get('/tenants');
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(4);
        expect(apiErr.message).toBe('unauthorized');
      }
    });

    it('401 with empty body → generic fallback prompts loopscale login', async () => {
      const fetchFn = fakeFetch(401, {});
      const client = new ApiClient({ baseURL, token: null, fetchFn });
      try {
        await client.get('/tenants');
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(4);
        expect(apiErr.message).toContain('loopscale login');
      }
    });

    it('409 with server error body → uses server message with actionable hint', async () => {
      const fetchFn = fakeFetch(409, {
        code: 'DEPLOY_IN_PROGRESS',
        message: 'A deploy is already in progress for this environment.',
      });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.post('/deploys', {});
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(3);
        expect(apiErr.statusCode).toBe(409);
        expect(apiErr.message).toContain(
          'A deploy is already in progress for this environment.'
        );
        expect(apiErr.message).toContain('try again later');
      }
    });

    // A 409 without a code says nothing of a deploy: it is a conflict of state, shown as one
    // (getloopscale/loop-runtime#1441).
    it('409 without parseable body → a conflict of state, not a deploy in progress', async () => {
      const fn = async (_url: string, _init?: RequestInit) => {
        return {
          ok: false,
          status: 409,
          headers: new Headers(),
          json: async () => {
            throw new SyntaxError('Unexpected token');
          },
          text: async () => 'not json',
        } as unknown as Response;
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn: fn });

      try {
        await client.post('/deploys', {});
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(3);
        expect(apiErr.statusCode).toBe(409);
        expect(apiErr.code).toBe('CONFLICT');
        expect(apiErr.message).not.toContain('deploy');
      }
    });

    it('409 with a message and no code → the message, as a conflict of state', async () => {
      const fetchFn = fakeFetch(409, { message: 'State conflict' });
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 0 });

      await expect(client.post('/api/v1/projects/app/rollback', {})).rejects.toMatchObject({
        exitCode: 3, statusCode: 409, code: 'CONFLICT', message: 'State conflict',
      });
    });

    it('422 → surfaces server-side error message verbatim (Rule 8 fail-clear)', async () => {
      const fetchFn = fakeFetch(422, { error: 'validation failed: project name must be lowercase' });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.post('/tenants', {});
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(1);
        // Specific server message takes precedence over the generic fallback
        // ("Invalid request. Check your command arguments."). Generic only
        // fires when the body has no message AND no error field.
        expect(apiErr.message).toContain('validation failed');
      }
    });

    it('422 with empty body → generic fallback', async () => {
      const fetchFn = fakeFetch(422, {});
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.post('/tenants', {});
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.message).toContain('Invalid request');
      }
    });

    it('500 → surfaces server-side error message verbatim', async () => {
      const fetchFn = fakeFetch(500, { error: 'internal: database connection refused' });
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.get('/health');
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.exitCode).toBe(3);
        expect(apiErr.message).toContain('database connection refused');
      }
    });

    it('500 with empty body → generic fallback', async () => {
      const fetchFn = fakeFetch(500, {});
      const client = new ApiClient({ baseURL, token: null, fetchFn });

      try {
        await client.get('/health');
        fail('should have thrown');
      } catch (err) {
        const apiErr = err as ApiError;
        expect(apiErr.message).toContain('unavailable');
      }
    });

    it('error messages should not contain internal terms', async () => {
      const forbidden = [
        'ArgoCD', 'argocd', 'GitOps', 'gitops-push', 'CRD',
        'tenant_id', 'advisory lock', 'pg_advisory', 'Gitea',
        'MinIO', 'kubebuilder', 'envtest', 'Kaniko',
      ];

      const statuses = [401, 409, 422, 500];
      for (const status of statuses) {
        const fetchFn = fakeFetch(status, { error: 'err' });
        const client = new ApiClient({ baseURL, token: null, fetchFn });

        try {
          await client.get('/test');
        } catch (err) {
          const msg = (err as ApiError).message;
          for (const term of forbidden) {
            expect(msg).not.toContain(term);
          }
        }
      }
    });
  });

  describe('F-04/F-06: AUTH_SERVICE_UNAVAILABLE maps to exit code 4', () => {
    it('should map 503 with AUTH_SERVICE_UNAVAILABLE code to exit code 4', async () => {
      const fetchFn = fakeFetch(503, {
        code: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Authentication service is temporarily unavailable',
      });
      const client = new ApiClient({ baseURL, token: 'tok', fetchFn, maxRetries: 0 });

      try {
        await client.get('/test');
        fail('Expected ApiError');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).exitCode).toBe(4);
        expect((err as ApiError).code).toBe('AUTH_SERVICE_UNAVAILABLE');
      }
    });

    it('should map generic 503 to exit code 3 (not auth)', async () => {
      const fetchFn = fakeFetch(503, {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service temporarily unavailable',
      });
      const client = new ApiClient({ baseURL, token: 'tok', fetchFn, maxRetries: 0 });

      try {
        await client.get('/test');
        fail('Expected ApiError');
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).exitCode).toBe(3);
      }
    });
  });

  describe('lock contention and conflicts of state (getloopscale/loop-runtime#1441)', () => {
    it('sends a POST without an Idempotency-Key again after a 503 LOCK_TIMEOUT with Retry-After', async () => {
      let callCount = 0;
      const fetchFn = async (): Promise<Response> => {
        callCount++;
        if (callCount === 1) {
          return {
            ok: false, status: 503, headers: new Headers({ 'Retry-After': '0' }),
            json: async () => ({ code: 'LOCK_TIMEOUT', message: 'could not acquire environment lock within timeout' }),
          } as Response;
        }
        return { ok: true, status: 202, headers: new Headers(), json: async () => ({ status: 'in_progress' }) } as Response;
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      const result = await client.post<{ status: string }>('/api/v1/projects/app/rollback', {});

      expect(result.status).toBe('in_progress');
      expect(callCount).toBe(2);
    });

    it('shows the API message of a lock timeout when the repeats run out', async () => {
      const message = 'another deploy of this account is adding a project; send the request again in a few seconds';
      const fetchFn = fakeFetch(503, { code: 'LOCK_TIMEOUT', message }, { 'Retry-After': '0' });
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 0 });

      await expect(client.post('/api/v1/projects/app/rollback', {})).rejects.toMatchObject({
        exitCode: 3, statusCode: 503, code: 'LOCK_TIMEOUT', message,
      });
    });

    it('does not let a final lock timeout hide an earlier attempt that may have acted', async () => {
      let calls = 0;
      const fetchFn = async (): Promise<Response> => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        return {
          ok: false, status: 503, headers: new Headers({ 'Retry-After': '0' }),
          json: async () => ({ code: 'LOCK_TIMEOUT', message: 'another change to this environment holds its lock; send the request again in a moment' }),
        } as Response;
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await expect(client.del('/v1/sandboxes/sb-1')).rejects.toMatchObject({
        code: 'LOCK_TIMEOUT',
        message: expect.stringContaining('An earlier attempt may have'),
      });
      expect(calls).toBe(2);
    });

    it('shows a 409 that is not a deploy in progress as the server wrote it', async () => {
      const fetchFn = fakeFetch(409, {
        code: 'INVALID_TRANSITION',
        message: 'environment production is ROLLING_BACK; it cannot start a rollback',
      });
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 0 });

      await expect(client.post('/api/v1/projects/app/rollback', {})).rejects.toMatchObject({
        exitCode: 3,
        statusCode: 409,
        code: 'INVALID_TRANSITION',
        message: 'environment production is ROLLING_BACK; it cannot start a rollback',
      });
    });
  });

  describe('retry on transient errors', () => {
    it('should retry on 503 and succeed on second attempt', async () => {
      let callCount = 0;
      const fetchFn = async (_url: string, _init?: RequestInit): Promise<Response> => {
        callCount++;
        if (callCount === 1) {
          return { ok: false, status: 503, headers: new Headers(), json: async () => ({ code: 'SERVICE_UNAVAILABLE' }) } as Response;
        }
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ result: 'ok' }) } as Response;
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      const result = await client.get<{ result: string }>('/test');
      expect(result.result).toBe('ok');
      expect(callCount).toBe(2);
    });

    it('should not retry on 4xx errors', async () => {
      let callCount = 0;
      const fetchFn = async (_url: string, _init?: RequestInit): Promise<Response> => {
        callCount++;
        return { ok: false, status: 400, headers: new Headers(), json: async () => ({}) } as Response;
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 3 });

      try {
        await client.get('/test');
        fail('should have thrown');
      } catch (err) {
        expect((err as ApiError).statusCode).toBe(400);
      }
      expect(callCount).toBe(1);
    });
  });

  // #12: a POST is not idempotent. Repeating it after a timeout or a 502/504, when the server
  // may already have acted, ran a rollback twice and went back one release too many.
  describe('retry only what is safe to repeat', () => {
    const ok = { ok: true, status: 202, headers: new Headers(), json: async () => ({ ok: true }) } as Response;
    function failing(first: () => Response | never) {
      const calls: RequestInit[] = [];
      const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
        calls.push(init ?? {});
        return calls.length === 1 ? first() : ok;
      };
      return { calls, fetchFn };
    }
    const timeout = () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    };
    const status = (code: number, headers: Record<string, string> = {}) => () =>
      ({ ok: false, status: code, headers: new Headers(headers), json: async () => ({}) }) as Response;

    it('does not repeat a POST without Idempotency-Key after a timeout', async () => {
      const { calls, fetchFn } = failing(timeout);
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await expect(client.post('/api/v1/projects/p/rollback', { environment: 'production' })).rejects.toThrow();
      expect(calls).toHaveLength(1);
    });

    it('does not repeat a POST without Idempotency-Key after a 502 or a 504', async () => {
      for (const code of [502, 504]) {
        const { calls, fetchFn } = failing(status(code));
        const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

        await expect(client.post('/api/v1/projects/p/rollback', {})).rejects.toThrow();
        expect(calls).toHaveLength(1);
      }
    });

    it('repeats a POST that carries an Idempotency-Key after a timeout', async () => {
      const { calls, fetchFn } = failing(timeout);
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await client.post('/api/v1/builds', {}, { 'Idempotency-Key': 'k-1' });
      expect(calls).toHaveLength(2);
    });

    it('repeats a GET after a timeout', async () => {
      const { calls, fetchFn } = failing(timeout);
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await client.get('/api/v1/projects');
      expect(calls).toHaveLength(2);
    });

    // Node's fetch throws TypeError('fetch failed') and keeps the socket error in `cause`.
    const fetchFailed = (code: string) => () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
    };

    it('repeats a POST without Idempotency-Key when the connection was refused', async () => {
      const { calls, fetchFn } = failing(fetchFailed('ECONNREFUSED'));
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await client.post('/api/v1/projects/p/rollback', {});
      expect(calls).toHaveLength(2);
    });

    it('does not repeat a POST without Idempotency-Key when the connection dropped', async () => {
      const { calls, fetchFn } = failing(fetchFailed('ECONNRESET'));
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await expect(client.post('/api/v1/projects/p/rollback', {})).rejects.toThrow();
      expect(calls).toHaveLength(1);
    });

    it('takes a 404 on a repeated DELETE as the delete the lost answer already made', async () => {
      const calls: RequestInit[] = [];
      const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
        calls.push(init ?? {});
        if (calls.length === 1) timeout();
        return status(404)();
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await client.del('/v1/sandboxes/sb-1');
      expect(calls).toHaveLength(2);
    });

    it('reports a 404 after a DELETE the server refused with 429 as not found', async () => {
      const calls: RequestInit[] = [];
      const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
        calls.push(init ?? {});
        return calls.length === 1 ? status(429, { 'Retry-After': '0' })() : status(404)();
      };
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await expect(client.del('/v1/sandboxes/sb-1')).rejects.toMatchObject({ statusCode: 404 });
    });

    it('still reports a 404 on the first DELETE as not found', async () => {
      const { fetchFn } = failing(status(404));
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      await expect(client.del('/v1/sandboxes/sb-1')).rejects.toMatchObject({ statusCode: 404 });
    });

    it('repeats a POST refused with 429, after the Retry-After the server sent', async () => {
      const { calls, fetchFn } = failing(status(429, { 'Retry-After': '0' }));
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 1 });

      const started = Date.now();
      await client.post('/api/v1/projects/p/rollback', {});
      expect(calls).toHaveLength(2);
      // The backoff alone waits about a second; Retry-After: 0 asks for no wait.
      expect(Date.now() - started).toBeLessThan(500);
    });
  });

  // A repeat waits at least what Retry-After asks for (#140). A longer wait than the client
  // allows used to be cut to 30 seconds, so the repeat met the same refusal.
  describe('Retry-After longer than the client waits (#140)', () => {
    const message = 'The cell has no room for this deploy.';
    function refusing(code: number, retryAfter: string, apiCode = 'CELL_CAPACITY_EXHAUSTED') {
      const calls: RequestInit[] = [];
      const fetchFn = async (_url: string, init?: RequestInit): Promise<Response> => {
        calls.push(init ?? {});
        return {
          ok: false, status: code, headers: new Headers({ 'Retry-After': retryAfter }),
          json: async () => ({ code: apiCode, message }),
        } as Response;
      };
      return { calls, fetchFn };
    }

    it('stops instead of repeating early, and says when to send the command again', async () => {
      const { calls, fetchFn } = refusing(503, '120');
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 3 });

      const started = Date.now();
      const err = await client.post('/api/v1/deploys', {}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ exitCode: 3, statusCode: 503, code: 'CELL_CAPACITY_EXHAUSTED' });
      expect((err as ApiError).message).toBe(`${message} Send the command again in 120 seconds.`);
      expect(calls).toHaveLength(1);
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('reads a Retry-After given as an HTTP date and rounds the seconds up', async () => {
      const { calls, fetchFn } = refusing(503, new Date(Date.now() + 90_000).toUTCString());
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 3 });

      const err = (await client.post('/api/v1/deploys', {}).catch((e: unknown) => e)) as ApiError;
      expect(err.message).toMatch(/Send the command again in (89|90) seconds\.$/);
      expect(calls).toHaveLength(1);
    });

    it('does not repeat a GET early either', async () => {
      const { calls, fetchFn } = refusing(503, '120', 'SERVICE_UNAVAILABLE');
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 3 });

      await expect(client.get('/api/v1/projects')).rejects.toThrow('Send the command again in 120 seconds.');
      expect(calls).toHaveLength(1);
    });

    it('does not repeat a 429 early either', async () => {
      const { calls, fetchFn } = refusing(429, '120', 'CELL_AT_CAPACITY');
      const client = new ApiClient({ baseURL, token: null, fetchFn, maxRetries: 3 });

      await expect(client.post('/api/v1/deploys', {})).rejects.toMatchObject({ statusCode: 429, code: 'CELL_AT_CAPACITY' });
      expect(calls).toHaveLength(1);
    });
  });
});
