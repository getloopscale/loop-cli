// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import * as fs from 'fs';
import * as path from 'path';

/** How long a saved key is replayed; past it the deploy starts with a new key. */
export const PENDING_BUILD_KEY_TTL_MS = 24 * 60 * 60 * 1000;

interface Entry {
  key: string;
  created_at: number;
}

/**
 * The Idempotency-Keys of build submissions whose answer was not received (#126), by the hash
 * of the request they were sent with. A deploy of the same request sends the saved key again,
 * so the API answers with the build it may already have started instead of starting another.
 * The file is in the CLI's config directory, not the project, so it never enters the source
 * archive whose digest is part of the request.
 */
export class PendingBuildKeys {
  private readonly filePath: string;

  constructor(dir: string, private readonly ttlMs = PENDING_BUILD_KEY_TTL_MS) {
    this.filePath = path.join(dir, 'pending-builds.json');
  }

  /** The key saved for the request hash, unless it is older than the TTL. */
  get(hash: string, nowMs: number): string | undefined {
    const entry = this.read()[hash];
    if (!entry || nowMs - entry.created_at > this.ttlMs) return undefined;
    return entry.key;
  }

  put(hash: string, key: string, nowMs: number): void {
    const entries = this.fresh(nowMs);
    entries[hash] = { key, created_at: nowMs };
    this.write(entries);
  }

  delete(hash: string, nowMs: number): void {
    const entries = this.fresh(nowMs);
    delete entries[hash];
    this.write(entries);
  }

  /** The entries younger than the TTL; older ones are dropped on the next write. */
  private fresh(nowMs: number): Record<string, Entry> {
    const entries = this.read();
    for (const [hash, entry] of Object.entries(entries)) {
      if (nowMs - entry.created_at > this.ttlMs) delete entries[hash];
    }
    return entries;
  }

  private read(): Record<string, Entry> {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const entries: Record<string, Entry> = {};
      for (const [hash, value] of Object.entries(parsed as Record<string, unknown>)) {
        const e = value as Partial<Entry> | null;
        if (e && typeof e.key === 'string' && typeof e.created_at === 'number') {
          entries[hash] = { key: e.key, created_at: e.created_at };
        }
      }
      return entries;
    } catch {
      return {};
    }
  }

  private write(entries: Record<string, Entry>): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }
}
