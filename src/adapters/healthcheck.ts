// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

/** The longest healthcheck the API accepts, in bytes. */
export const MAX_HEALTHCHECK_LENGTH = 512;

/** What the API suggests when it refuses a healthcheck; the CLI says the same. */
export const HEALTHCHECK_HINT = 'Set it to the path your server answers with 200, such as /health.';

/**
 * Says what is wrong with a healthcheck, or returns null when the API would accept it.
 *
 * Mirrors loop-runtime `api/internal/validation/health_path.go`, which answers 400
 * INVALID_HEALTHCHECK on `POST /api/v1/builds`: empty (the API then probes /health), or a
 * path that starts with `/`, has only visible ASCII and is at most 512 bytes long. The
 * checks run in the API's order and with its wording, so both sides report the same thing.
 */
export function healthcheckProblem(value: string): string | null {
  if (value === '') {
    return null;
  }
  const length = Buffer.byteLength(value, 'utf8');
  if (length > MAX_HEALTHCHECK_LENGTH) {
    return `healthcheck too long (${length} chars, max ${MAX_HEALTHCHECK_LENGTH})`;
  }
  if (!value.startsWith('/')) {
    return `healthcheck must be an HTTP path starting with '/', got ${JSON.stringify(value)}`;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      return `healthcheck must contain only visible ASCII characters, got ${JSON.stringify(value)}`;
    }
  }
  return null;
}
