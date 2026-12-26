// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { randomUUID } from 'crypto';
import { getDashboardUrl, getDefaultApiUrl, API_REQUEST_TIMEOUT_MS } from '../config/constants';
import { injectTraceContext } from '../tracing/propagation';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * HTTP status codes that are safe to retry (server-side transient errors).
 * T-06: Added 429 (CELL_AT_CAPACITY from admission gate) — the platform is
 * advertising backpressure, not rejecting permanently. CLI should retry with
 * exponential backoff instead of exiting 3.
 */
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

/**
 * Max retry attempts for transient errors. T-06: bumped 3→5 so backoff ends
 * at 16s before giving up (covers full admission gate queue drain cycle).
 */
const MAX_RETRIES = 5;

/** Base delay between retries in ms (doubles each attempt: 1s, 2s, 4s, 8s, 16s). */
const RETRY_BASE_DELAY_MS = 1000;

/** Jitter ±10% added to backoff to avoid thundering-herd retry storms. */
const RETRY_JITTER_PCT = 0.1;

/**
 * Longest wait a server's Retry-After can ask for that the CLI waits out before repeating. A
 * longer wait stops the command, which says when to send it again (#140): a repeat sent before
 * the time the server asked for meets the same refusal (RFC 9110 §10.2.3).
 */
const MAX_RETRY_AFTER_WAIT_MS = 30_000;

/** Methods that are idempotent by definition (RFC 9110 §9.2.2), so a repeat cannot act twice. */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);

/**
 * Whether a failed attempt may be sent again (#12). An idempotent method, or a request with an
 * Idempotency-Key the server deduplicates, repeats on every transient failure. Any other request
 * repeats only when the failure shows the server did not act on it: 429, 503 with Retry-After,
 * or a refused connection. After a timeout, a reset or a 502/504 the server may already have
 * acted, and a repeated rollback would go back one release more.
 */
function mayRepeat(
  method: string,
  headers: Record<string, string>,
  failure: { status: number; retryAfter: boolean } | { network: 'refused' | 'other' },
): boolean {
  const safe =
    IDEMPOTENT_METHODS.has(method.toUpperCase()) ||
    Object.keys(headers).some((h) => h.toLowerCase() === 'idempotency-key');
  if ('network' in failure) return safe || failure.network === 'refused';
  if (!RETRYABLE_STATUS_CODES.has(failure.status)) return false;
  if (safe) return true;
  return failure.status === 429 || (failure.status === 503 && failure.retryAfter);
}

/**
 * Whether the server refused the connection, so it never saw the request. Node's fetch throws
 * TypeError('fetch failed') and keeps the socket error, with its code, in `cause`.
 */
function connectionRefused(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if ((e as NodeJS.ErrnoException).code === 'ECONNREFUSED' || e.message.includes('ECONNREFUSED')) {
      return true;
    }
  }
  return false;
}

/** Waits ms, and stops waiting with the signal's reason when it aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The wait a Retry-After header asks for, in seconds or as an HTTP date; undefined if absent. */
function retryAfterMs(value: string | null | undefined, nowMs: number): number | undefined {
  if (value === null || value === undefined || value.trim() === '') return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - nowMs;
  if (!Number.isFinite(ms)) return undefined;
  return Math.max(0, ms);
}

/**
 * Aborts the requests of the running command when it gives up (getloopscale/loop-runtime#1441).
 * A CLI process runs one command at a time, so one controller serves every client: once the
 * command's timeout fires, the request in flight is aborted and no repeat is sent, so a
 * command never reports a timeout and then acts.
 */
let pendingRequests = new AbortController();

/** Starts the requests of a new command, which the previous command giving up does not stop. */
export function beginCommandRequests(): void {
  pendingRequests = new AbortController();
}

/** Stops every request of the running command: the one in flight and any repeat not yet sent. */
export function abortPendingRequests(): void {
  pendingRequests.abort(new Error('The command gave up waiting for the API.'));
}

/** CLI version for User-Agent header. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version: CLI_VERSION } = require('../../package.json');

export interface ApiClientOptions {
  baseURL?: string;
  token?: string | null;
  fetchFn?: FetchFn;
  /** Max retry attempts for transient errors. Default: 3. Set to 0 to disable. */
  maxRetries?: number;
  /**
   * Called when a 401 is received. Should attempt token refresh and return
   * a new access token, or null if refresh fails. The request will be
   * retried once with the new token.
   */
  onUnauthorized?: () => Promise<string | null>;
}

/** The network error and its socket cause, e.g. "fetch failed (connect ECONNREFUSED 127.0.0.1:1)". */
function describeNetworkFailure(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause instanceof Error ? err.cause.message : '';
  return cause && !err.message.includes(cause) ? `${err.message} (${cause})` : err.message;
}

/** Whether a fetch failed before any response: refused, reset, DNS failure or timeout. */
export function isNetworkFailure(err: unknown): boolean {
  return err instanceof Error && (
    err.message.includes('ECONNRESET') ||
    err.message.includes('ECONNREFUSED') ||
    err.message.includes('fetch failed') ||
    err.name === 'TimeoutError'
  );
}

/**
 * The API did not answer: refused, reset, DNS or timeout. The message names the base URL the
 * client tried (#92), so a wrong LOOPSCALE_URL shows up in the error itself, and keeps the
 * network reason ("fetch failed", "ECONNREFUSED") that callers match on.
 */
export class ApiUnreachableError extends Error {
  readonly url: string;
  readonly reason: string;

  constructor(url: string, cause: unknown) {
    const reason = describeNetworkFailure(cause);
    super(`Cannot reach the LoopScale API at ${url}: ${reason}`, { cause });
    this.name = 'ApiUnreachableError';
    this.url = url;
    this.reason = reason;
  }
}

/**
 * Where a person changes plan, from the `upgrade_url` of a 402. The API sends a path of the
 * dashboard (`/billing`) or an absolute URL; anything else falls back to the billing page.
 */
function planUpgradeUrl(upgradeUrl?: string | null): string {
  if (typeof upgradeUrl === 'string' && /^https?:\/\//.test(upgradeUrl)) return upgradeUrl;
  const path = typeof upgradeUrl === 'string' && /^\/[^/]/.test(upgradeUrl) ? upgradeUrl : '/billing';
  return `${getDashboardUrl().replace(/\/+$/, '')}${path}`;
}

export class ApiError extends Error {
  public readonly exitCode: number;
  public readonly statusCode: number;
  public readonly code: string;

  /**
   * Plan v1.2 T5.1 (M4) — preserve the underlying error chain so verbose
   * mode (`LOOPSCALE_DEBUG=1`) can render the root cause without losing
   * stack/context. Mirrors the Error.cause shape introduced in Node 16.9.
   */
  constructor(message: string, exitCode: number, statusCode: number, code?: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ApiError';
    this.exitCode = exitCode;
    this.statusCode = statusCode;
    this.code = code ?? 'API_ERROR';
  }

  /**
   * Single source of truth for HTTP status → exit code + message mapping.
   * Used by both ApiClient and source-upload adapter to avoid divergence.
   */
  static fromHttpStatus(
    status: number,
    serverMessage?: string | null,
    serverCode?: string,
    upgradeUrl?: string | null,
  ): ApiError {
    if (status === 401) {
      return new ApiError(
        serverMessage || 'Not authenticated. Run: loopscale login',
        4, status, serverCode ?? 'AUTH_REQUIRED',
      );
    }
    if (status === 403) {
      return new ApiError(
        serverMessage || 'Permission denied. Check your account access.',
        4, status, serverCode ?? 'PERMISSION_DENIED',
      );
    }
    if (status === 402) {
      const refusal = serverMessage || 'Plan limit reached. Upgrade your plan to continue.';
      const where = planUpgradeUrl(upgradeUrl);
      // A suspended account keeps its plan and has to pay (getloopscale/loop-runtime#1388).
      const action = serverCode === 'ACCOUNT_SUSPENDED' ? 'update the payment method' : 'change your plan';
      // The console's refusals already name the address; saying it twice reads as a glitch.
      return new ApiError(
        refusal.includes(where) ? refusal : `${refusal} See ${where} to ${action}.`,
        3, status, serverCode ?? 'PLAN_LIMIT_EXCEEDED',
      );
    }
    if (status === 409) {
      // Only DEPLOY_IN_PROGRESS says a deploy is running. Any other 409, with or without a
      // code, is a conflict of state that waiting does not fix, so the server's words are
      // shown as they are (getloopscale/loop-runtime#1441).
      if (serverCode === 'DEPLOY_IN_PROGRESS') {
        return new ApiError(
          serverMessage
            ? `${serverMessage} Wait for it to complete, or try again later.`
            : 'A deploy is already in progress for this environment. Wait for it to complete, or try again later.',
          3, status, serverCode,
        );
      }
      return new ApiError(
        serverMessage || 'The request conflicts with the current state of the project.',
        3, status, serverCode ?? 'CONFLICT',
      );
    }
    if (status === 422) {
      return new ApiError(
        serverMessage || 'Invalid request. Check your command arguments.',
        1, status, serverCode ?? 'VALIDATION_FAILED',
      );
    }
    if (status >= 500) {
      if (serverCode === 'AUTH_SERVICE_UNAVAILABLE') {
        return new ApiError(
          serverMessage || 'Authentication service is temporarily unavailable. Try again in a moment.',
          4, status, 'AUTH_SERVICE_UNAVAILABLE',
        );
      }
      // Sprint 8 v3.2 / CHG-002a / D-7 — explicit MAINTENANCE_MODE handling.
      // Distinct from generic 503 because the CLI should NOT silently retry
      // (operator-initiated, can last minutes for PG resize). Show the
      // operator's message verbatim so users understand the planned downtime.
      // A lock that stayed busy past its timeout, after the repeats the client allows. The
      // server's message says which lock (getloopscale/loop-runtime#1441).
      if (serverCode === 'LOCK_TIMEOUT') {
        return new ApiError(
          serverMessage || 'The environment was busy with another change. Send the command again in a moment.',
          3, status, 'LOCK_TIMEOUT',
        );
      }
      if (serverCode === 'MAINTENANCE_MODE') {
        return new ApiError(
          serverMessage || 'LoopScale is in maintenance mode. Mutations are temporarily disabled.',
          3, status, 'MAINTENANCE_MODE',
        );
      }
      return new ApiError(
        serverMessage || 'Service unavailable. Try again in a moment.',
        3, status, serverCode ?? 'SERVICE_UNAVAILABLE',
      );
    }
    if (status >= 400 && status < 500) {
      return new ApiError(
        serverMessage || `Request failed (HTTP ${status}). Check your command arguments.`,
        1, status, serverCode ?? 'API_ERROR',
      );
    }
    return new ApiError(
      serverMessage || `Request failed (HTTP ${status}).`,
      3, status, serverCode ?? 'API_ERROR',
    );
  }
}

/**
 * ApiClient — low-level HTTP client used by all LoopScale CLI commands.
 *
 * Retry policy (T-06 from docs/plans/50k-immediate-focus.md):
 *   - HTTP 429 (CELL_AT_CAPACITY backpressure from admission gate)
 *   - HTTP 502 (bad gateway, transient)
 *   - HTTP 503 (SERVICE_UNAVAILABLE, circuit breaker)
 *   - HTTP 504 (gateway timeout)
 *   - Network errors: ECONNRESET, ECONNREFUSED, fetch failed, TimeoutError
 *
 * Backoff: 1s, 2s, 4s, 8s, 16s (exponential × 2) with ±10% jitter to avoid
 * thundering-herd retry storms. maxRetries=5 default (configurable via opts).
 *
 * The platform advertises backpressure with 429/503 precisely because these
 * are *recoverable* — the CLI should wait and retry, not exit. Only after
 * all 5 retries exhausted does the CLI exit with code 3 (deploy failure).
 *
 * For non-retryable client errors (400, 401, 403, 404, 409, 422), the error
 * is thrown immediately — no backoff. Exit codes follow spec mapping at
 * mapError() above.
 */
export class ApiClient {
  private readonly baseURL: string;
  private token: string | null;
  private readonly fetchFn: FetchFn;
  private readonly maxRetries: number;
  private readonly onUnauthorized?: () => Promise<string | null>;

  constructor(opts: ApiClientOptions = {}) {
    this.baseURL = opts.baseURL ?? getDefaultApiUrl();
    this.token = opts.token ?? null;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.maxRetries = opts.maxRetries ?? MAX_RETRIES;
    this.onUnauthorized = opts.onUnauthorized;
  }

  async get<T = unknown>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  async post<T = unknown>(
    path: string,
    body: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    return this.request<T>('POST', path, body, extraHeaders);
  }

  async patch<T = unknown>(
    path: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    return this.request<T>('PATCH', path, body);
  }

  async del<T = unknown>(path: string): Promise<T> {
    return this.request<T>('DELETE', path);
  }

  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
    isRetryAfterRefresh = false,
    earlierMayHaveActed = false,
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Correlation-ID': randomUUID(),
      'User-Agent': `loopscale-cli/${CLI_VERSION}`,
      ...extraHeaders,
    };

    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    // Inject W3C TraceContext so CLI spans become parent of API spans.
    injectTraceContext(headers);

    const url = `${this.baseURL}${path}`;
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;

    let lastError: ApiError | Error | undefined;
    let serverDelayMs: number | undefined;
    // Whether an earlier attempt may have reached the server and acted: a timeout, a dropped
    // connection or a 502/504. A 429, a 503 with Retry-After or a refused connection did not.
    // The attempts before a token refresh count too.
    let mayHaveActed = earlierMayHaveActed;

    const gaveUp = pendingRequests.signal;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0 && serverDelayMs !== undefined) {
        await sleep(serverDelayMs, gaveUp);
        serverDelayMs = undefined;
      } else if (attempt > 0) {
        // T-06: exponential backoff with ±10% jitter to avoid thundering-herd.
        // Attempts 1..5 → 1s, 2s, 4s, 8s, 16s (±10%).
        const base = RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1);
        const jitter = base * RETRY_JITTER_PCT * (Math.random() * 2 - 1);
        const delay = Math.floor(base + jitter);
        await sleep(delay, gaveUp);
      }
      gaveUp.throwIfAborted();

      try {
        const init: RequestInit = {
          method,
          headers,
          body: bodyStr,
          signal: AbortSignal.any([AbortSignal.timeout(API_REQUEST_TIMEOUT_MS), gaveUp]),
        };

        const res = await this.fetchFn(url, init);

        if (!res.ok) {
          let errorBody: { code?: string; message?: string } | null = null;
          try {
            errorBody = (await res.json()) as { code?: string; message?: string };
          } catch {
            /* ignore parse errors */
          }
          // A body cut short by the abort reads as a parse error: the command gave up, and a
          // refresh or a repeat must not follow.
          gaveUp.throwIfAborted();

          // 401 + onUnauthorized callback → attempt token refresh once
          if (res.status === 401 && this.onUnauthorized && !isRetryAfterRefresh) {
            const newToken = await this.onUnauthorized();
            if (newToken) {
              this.token = newToken;
              return this.request<T>(method, path, body, extraHeaders, true, mayHaveActed);
            }
          }

          // A DELETE repeated after a lost answer finds the resource gone: the earlier attempt
          // made the delete the caller asked for, so this is its success, not a missing resource.
          if (res.status === 404 && mayHaveActed && method.toUpperCase() === 'DELETE') {
            return undefined as T;
          }

          let apiError = this.mapError(res.status, errorBody);
          // A lock timeout says the change was not made. An earlier attempt that timed out or
          // lost its connection may have made it, and the last answer cannot say otherwise.
          if (apiError.code === 'LOCK_TIMEOUT' && mayHaveActed) {
            apiError = new ApiError(
              `${apiError.message} An earlier attempt may have completed; check the state before sending the command again.`,
              apiError.exitCode, apiError.statusCode, apiError.code,
            );
          }

          // Sprint 8 v3.2 / CHG-002a / D-7: MAINTENANCE_MODE is operator-initiated
          // and can persist for minutes during PG resize / mgmt rolling upgrade.
          // Skip the retry loop — surface the message immediately so the user
          // understands the planned downtime instead of seeing 5 silent retries.
          if (apiError.code === 'MAINTENANCE_MODE') {
            throw apiError;
          }

          const retryAfter = retryAfterMs(res.headers?.get?.('Retry-After'), Date.now());
          if (
            attempt < this.maxRetries &&
            mayRepeat(method, headers, { status: res.status, retryAfter: retryAfter !== undefined })
          ) {
            // The server asked for a longer wait than the command waits: stop, and say when to
            // send it again, instead of repeating before the server is ready (#140).
            if (retryAfter !== undefined && retryAfter > MAX_RETRY_AFTER_WAIT_MS) {
              throw new ApiError(
                `${apiError.message} Send the command again in ${Math.ceil(retryAfter / 1000)} seconds.`,
                apiError.exitCode, apiError.statusCode, apiError.code,
              );
            }
            lastError = apiError;
            serverDelayMs = retryAfter;
            mayHaveActed ||= !(res.status === 429 || (res.status === 503 && retryAfter !== undefined));
            continue;
          }

          throw apiError;
        }

        if (res.status === 204) {
          return undefined as T;
        }

        return (await res.json()) as T;
      } catch (err) {
        if (err instanceof ApiError) {
          // Mapped above and already judged by mayRepeat: it reached here to be thrown.
          throw err;
        }
        // The command gave up: the abort is not a network failure to repeat.
        gaveUp.throwIfAborted();

        // Network errors (ECONNRESET, ECONNREFUSED, etc.) — retry
        const isNetworkError = isNetworkFailure(err);

        const network = connectionRefused(err) ? 'refused' : 'other';
        if (isNetworkError && attempt < this.maxRetries && mayRepeat(method, headers, { network })) {
          lastError = err as Error;
          mayHaveActed ||= network !== 'refused';
          continue;
        }

        if (isNetworkError) {
          throw new ApiUnreachableError(this.baseURL, err);
        }
        throw err;
      }
    }

    // Should not reach here, but safety net
    throw lastError ?? new ApiError('Request failed after retries.', 3, 0);
  }

  private mapError(
    status: number,
    body?: { code?: string; message?: string; error?: string; upgrade_url?: string } | null,
  ): ApiError {
    // Some legacy routes (e.g. /api/v1/domains) respond with {"error": "..."}
    // instead of the canonical {"code", "message"} shape. We accept either so
    // the CLI surfaces the specific server-side message instead of falling
    // back to "Request failed (HTTP 400). Check your command arguments." —
    // a Rule 8 (fail-clear) violation observed during dogfood iter 13.
    const message = body?.message ?? body?.error;
    return ApiError.fromHttpStatus(status, message, body?.code, body?.upgrade_url);
  }
}
