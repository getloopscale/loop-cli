// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors
//
// The CLI checks a healthcheck with the rule the API applies to `apps[].healthcheck`
// (loop-runtime `api/internal/validation/health_path.go`), so a bad path fails before
// the upload instead of as a 400 INVALID_HEALTHCHECK after it.

import { healthcheckProblem, MAX_HEALTHCHECK_LENGTH } from '../../../src/adapters/healthcheck';

describe('healthcheckProblem', () => {
  it.each(['', '/', '/health', '/api/v1/ready?probe=1', `/${'a'.repeat(MAX_HEALTHCHECK_LENGTH - 1)}`])(
    'accepts %j',
    (value) => {
      expect(healthcheckProblem(value)).toBeNull();
    },
  );

  it('refuses a value that does not start with a slash', () => {
    expect(healthcheckProblem('health')).toBe(`healthcheck must be an HTTP path starting with '/', got "health"`);
  });

  it('refuses a full URL', () => {
    expect(healthcheckProblem('http://localhost/health')).toMatch(/must be an HTTP path starting with '\/'/);
  });

  it.each(['/he alth', '/health\n', '/héalth', '/\u0000'])('refuses %j, which has a character that is not visible ASCII', (value) => {
    expect(healthcheckProblem(value)).toMatch(/must contain only visible ASCII characters/);
  });

  it('refuses a path longer than 512 characters', () => {
    expect(healthcheckProblem(`/${'a'.repeat(MAX_HEALTHCHECK_LENGTH)}`)).toBe('healthcheck too long (513 chars, max 512)');
  });

  it('counts bytes as the API does, so 300 two-byte characters are too long', () => {
    expect(healthcheckProblem(`/${'é'.repeat(300)}`)).toMatch(/too long \(601 chars, max 512\)/);
  });
});
