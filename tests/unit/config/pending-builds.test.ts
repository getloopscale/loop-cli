// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors
//
// The saved Idempotency-Keys of build submissions whose answer was lost (#126).

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PendingBuildKeys, PENDING_BUILD_KEY_TTL_MS } from '../../../src/config/pending-builds';

describe('PendingBuildKeys', () => {
  let dir: string;
  const file = (): string => path.join(dir, 'pending-builds.json');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-builds-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a key by body hash', () => {
    const store = new PendingBuildKeys(dir);
    store.put('h1', 'key-1', 1000);
    expect(store.get('h1', 2000)).toBe('key-1');
    expect(store.get('h2', 2000)).toBeUndefined();
    store.delete('h1', 3000);
    expect(store.get('h1', 3000)).toBeUndefined();
  });

  it('ignores and prunes entries older than the TTL', () => {
    const store = new PendingBuildKeys(dir);
    store.put('old', 'key-old', 0);
    expect(store.get('old', PENDING_BUILD_KEY_TTL_MS + 1)).toBeUndefined();
    store.put('new', 'key-new', PENDING_BUILD_KEY_TTL_MS + 1);
    const saved = JSON.parse(fs.readFileSync(file(), 'utf-8'));
    expect(Object.keys(saved)).toEqual(['new']);
  });

  it('treats a missing or corrupt file as empty', () => {
    const store = new PendingBuildKeys(dir);
    expect(store.get('h1', 0)).toBeUndefined();
    fs.writeFileSync(file(), '{not json');
    expect(store.get('h1', 0)).toBeUndefined();
    store.put('h1', 'key-1', 0);
    expect(store.get('h1', 0)).toBe('key-1');
  });

  it('creates the directory and writes with mode 0600', () => {
    const nested = path.join(dir, 'config');
    new PendingBuildKeys(nested).put('h1', 'key-1', 0);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(nested, 'pending-builds.json')).mode & 0o777).toBe(0o600);
    }
  });
});
