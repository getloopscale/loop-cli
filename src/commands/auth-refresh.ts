// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

// loopscale auth refresh
//
// Access tokens live one hour; this command renews one without a new login.
//
// This command consumes the refresh_token already persisted by
// device-flow login and exchanges it for a fresh access token via the
// cloud service /v1/auth/token/refresh endpoint. On success it
// transparently updates the local config (atomic write), so the next CLI
// invocation uses the fresh credentials.
//
// A login made with --token and no --refresh-token stores no refresh token;
// the user then logs in again (#99).

export interface AuthRefreshTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface AuthRefreshDeps {
  getRefreshToken: () => string | null;
  saveToken: (
    token: string,
    email: string,
    team: string,
    refreshToken?: string,
    expiresIn?: number,
  ) => void;
  getEmail: () => string | null;
  getTeam: () => string | null;
  refreshFn: (refreshToken: string) => Promise<AuthRefreshTokenResponse | null>;
  writeTo: (msg: string) => void;
  writeError: (msg: string) => void;
}

export interface AuthRefreshOptions {
  json?: boolean;
}

export class AuthRefreshCommand {
  constructor(private readonly deps: AuthRefreshDeps) {}

  async execute(opts: AuthRefreshOptions = {}): Promise<number> {
    const json = Boolean(opts.json);

    const refreshToken = this.deps.getRefreshToken();
    if (!refreshToken) {
      const message =
        'No refresh token stored. Run: loopscale login';
      if (json) {
        this.deps.writeTo(
          JSON.stringify({
            ok: false,
            error: message,
            code: 'MISSING_REFRESH_TOKEN',
            exit_code: 4,
          }),
        );
      } else {
        this.deps.writeError(message);
      }
      return 4;
    }

    const tokens = await this.deps.refreshFn(refreshToken);
    if (!tokens) {
      const message =
        'Refresh token expired or invalid. Run: loopscale login';
      if (json) {
        this.deps.writeTo(
          JSON.stringify({
            ok: false,
            error: message,
            code: 'REFRESH_FAILED',
            exit_code: 4,
          }),
        );
      } else {
        this.deps.writeError(message);
      }
      return 4;
    }

    // Reuse the persisted email/team — refresh keeps the same identity,
    // does not switch users.
    const email = this.deps.getEmail() ?? '';
    const team = this.deps.getTeam() ?? '';
    this.deps.saveToken(
      tokens.access_token,
      email,
      team,
      tokens.refresh_token,
      tokens.expires_in,
    );

    if (json) {
      this.deps.writeTo(
        JSON.stringify({
          ok: true,
          expires_in: tokens.expires_in,
          team,
        }),
      );
    } else {
      this.deps.writeTo(
        `Refreshed credentials. New token expires in ${tokens.expires_in} seconds.`,
      );
    }
    return 0;
  }
}
