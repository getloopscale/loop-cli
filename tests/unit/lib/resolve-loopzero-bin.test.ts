// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors
//
// Plan v1.1 T2.1 (loopscale-cli-vercel-like-ux) — resolveLoopZeroBin tests.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveLoopZeroBin,
  validateCandidate,
  LoopZeroBinaryNotFoundError,
} from '../../../src/lib/resolve-loopzero-bin';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-bin-test-'));
  delete process.env.LOOPZERO_BIN;
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.LOOPZERO_BIN;
});

function writeExecutable(dir: string, contents = '#!/bin/sh\necho mock'): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'loopzero');
  fs.writeFileSync(filePath, contents);
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

describe('validateCandidate', () => {
  it('returns false for a directory', () => {
    expect(validateCandidate(tmpRoot)).toBe(false);
  });
  it('returns false for a missing path', () => {
    expect(validateCandidate(path.join(tmpRoot, 'nope'))).toBe(false);
  });
  it('returns false for a non-executable file', () => {
    const filePath = path.join(tmpRoot, 'file');
    fs.writeFileSync(filePath, 'x');
    fs.chmodSync(filePath, 0o644);
    expect(validateCandidate(filePath)).toBe(false);
  });
  it('returns true for an executable file', () => {
    const bin = writeExecutable(tmpRoot);
    expect(validateCandidate(bin)).toBe(true);
  });
});

describe('resolveLoopZeroBin — happy paths', () => {
  it('finds node_modules/.bin/loopzero at cwd', () => {
    const expected = writeExecutable(path.join(tmpRoot, 'node_modules', '.bin'));
    expect(resolveLoopZeroBin(tmpRoot)).toBe(expected);
  });

  it('finds node_modules/.bin/loopzero in ancestor (monorepo workspace)', () => {
    const expected = writeExecutable(path.join(tmpRoot, 'node_modules', '.bin'));
    const deep = path.join(tmpRoot, 'apps', 'api', 'src');
    fs.mkdirSync(deep, { recursive: true });
    expect(resolveLoopZeroBin(deep)).toBe(expected);
  });

  it('honors LOOPZERO_BIN env var with a valid executable', () => {
    const bin = writeExecutable(path.join(tmpRoot, 'custom'));
    process.env.LOOPZERO_BIN = bin;
    expect(resolveLoopZeroBin(tmpRoot)).toBe(bin);
  });
});

describe('resolveLoopZeroBin — error paths', () => {
  it('throws LoopZeroBinaryNotFoundError when nothing resolves', () => {
    // PATH cleared so `which loopzero` cannot succeed.
    const originalPath = process.env.PATH;
    process.env.PATH = '/this/path/does/not/exist';
    try {
      expect(() => resolveLoopZeroBin(tmpRoot)).toThrow(LoopZeroBinaryNotFoundError);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('LoopZeroBinaryNotFoundError message includes install hint', () => {
    try {
      throw new LoopZeroBinaryNotFoundError();
    } catch (err) {
      expect((err as LoopZeroBinaryNotFoundError).message).toContain('npm install loopzero');
      expect((err as LoopZeroBinaryNotFoundError).message).toContain('npm install -g loopzero');
    }
  });
});

describe('resolveLoopZeroBin — EC-1 (LOOPZERO_BIN points to directory or missing)', () => {
  it('rejects LOOPZERO_BIN pointing at a directory', () => {
    process.env.LOOPZERO_BIN = tmpRoot; // tmpRoot is a directory
    expect(() => resolveLoopZeroBin(tmpRoot)).toThrow(/LOOPZERO_BIN/);
  });

  it('rejects LOOPZERO_BIN pointing at a missing path', () => {
    process.env.LOOPZERO_BIN = path.join(tmpRoot, 'nope');
    expect(() => resolveLoopZeroBin(tmpRoot)).toThrow(/LOOPZERO_BIN/);
  });
});

describe('resolveLoopZeroBin — EC-6 (local bin not executable)', () => {
  it('throws actionable error when no executable found anywhere (local bin without +x)', () => {
    // Local bin without executable bit set.
    const binDir = path.join(tmpRoot, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'loopzero'), 'x');
    fs.chmodSync(path.join(binDir, 'loopzero'), 0o644);
    const originalPath = process.env.PATH;
    process.env.PATH = '/this/path/does/not/exist';
    try {
      expect(() => resolveLoopZeroBin(tmpRoot)).toThrow(LoopZeroBinaryNotFoundError);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('falls through when local bin is not executable (continues to system PATH)', () => {
    // Non-executable local + executable global (simulate via LOOPZERO_BIN as the global).
    const binDir = path.join(tmpRoot, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'loopzero'), 'x');
    fs.chmodSync(path.join(binDir, 'loopzero'), 0o644);
    const global = writeExecutable(path.join(tmpRoot, 'global'));
    process.env.LOOPZERO_BIN = global;
    expect(resolveLoopZeroBin(tmpRoot)).toBe(global);
  });
});
