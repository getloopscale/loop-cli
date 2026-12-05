// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { accountOfToken } from '../../../src/register/project';

function tokenWith(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

describe('accountOfToken', () => {
  it('reads the account ID and email of a session token', () => {
    expect(accountOfToken(tokenWith({ sub: 'acc-1', email: 'ana@example.com' }))).toEqual({ id: 'acc-1', email: 'ana@example.com' });
  });

  it('returns null for an API key, which is not a JWT', () => {
    expect(accountOfToken('lsk_live_0123456789')).toBeNull();
  });

  it('returns null when the token names no email', () => {
    expect(accountOfToken(tokenWith({ sub: 'acc-1' }))).toBeNull();
  });

  it('returns null when the payload is not JSON', () => {
    expect(accountOfToken('a.not-json.c')).toBeNull();
  });

  it('returns null without a token', () => {
    expect(accountOfToken(null)).toBeNull();
  });
});
