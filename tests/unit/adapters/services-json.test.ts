// SPDX-License-Identifier: Apache-2.0
// Copyright 2025-2026 The LoopScale Authors
//
// Plan v1.1 T1.1 (loopscale-cli-vercel-like-ux) — services.json discovery tests.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  findServicesJson,
  ServicesJsonOverrideError,
} from '../../../src/adapters/services-json';

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'services-json-test-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeServicesJson(dir: string, content = '{}'): string {
  const loopScaleDir = path.join(dir, '.loopscale');
  fs.mkdirSync(loopScaleDir, { recursive: true });
  const filePath = path.join(loopScaleDir, 'services.json');
  fs.writeFileSync(filePath, content);
  return filePath;
}

describe('findServicesJson — walk-up discovery', () => {
  it('finds .loopscale/services.json in cwd', () => {
    const expected = writeServicesJson(tmpRoot);
    const result = findServicesJson(tmpRoot, tmpRoot);
    expect(result).not.toBeNull();
    expect(result?.path).toBe(expected);
  });

  it('finds .loopscale/services.json in ancestor before gitRoot', () => {
    const expected = writeServicesJson(tmpRoot);
    const deep = path.join(tmpRoot, 'apps', 'api', 'src');
    fs.mkdirSync(deep, { recursive: true });
    const result = findServicesJson(deep, tmpRoot);
    expect(result?.path).toBe(expected);
  });

  it('stops at gitRoot — returns null when .loopscale/services.json sits above gitRoot', () => {
    const repo = path.join(tmpRoot, 'repo');
    const above = tmpRoot; // ancestor of repo
    fs.mkdirSync(repo);
    writeServicesJson(above);
    const result = findServicesJson(repo, repo);
    expect(result).toBeNull();
  });

  it('returns null when no services.json exists anywhere in scope', () => {
    const cwd = path.join(tmpRoot, 'src');
    fs.mkdirSync(cwd);
    const result = findServicesJson(cwd, tmpRoot);
    expect(result).toBeNull();
  });

  it('stops at filesystem root (no infinite loop)', () => {
    // Use the actual filesystem root as both cwd and gitRoot equivalent.
    const result = findServicesJson('/', '/');
    expect(result === null || result?.path === '/.loopscale/services.json').toBe(true);
  });
});

describe('findServicesJson — --services-json override (EC-4)', () => {
  it('respects --services-json override pointing at custom distDir', () => {
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(outDir);
    const customPath = path.join(outDir, 'services.json');
    fs.writeFileSync(customPath, '{"version":2}');
    const result = findServicesJson(tmpRoot, tmpRoot, customPath);
    expect(result?.path).toBe(customPath);
  });

  it('throws ServicesJsonOverrideError when override target is absent', () => {
    const missing = path.join(tmpRoot, 'out', 'services.json');
    expect(() => findServicesJson(tmpRoot, tmpRoot, missing)).toThrow(
      ServicesJsonOverrideError,
    );
  });
});
