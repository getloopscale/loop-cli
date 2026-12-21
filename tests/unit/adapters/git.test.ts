// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createSourceBundle,
  computeContentHash,
  createTarBundle,
  getSourceIdentifier,
  checkSensitiveFilesOnDisk,
} from '../../../src/adapters/git';

describe('createSourceBundle', () => {
  let tmpDir: string;
  const origCwd = process.cwd();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-source-test-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // The platform builds from a tar.gz and refuses a git bundle
  // (SOURCE_ARCHIVE_REJECTED), so a project in a git work tree with commits
  // is sent as a tar.gz too.
  it('sends a gzip tar even from a git repository with commits', async () => {
    execSync('git init', { stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { stdio: 'pipe' });
    execSync('git config user.name "Test"', { stdio: 'pipe' });
    fs.writeFileSync(path.join(tmpDir, 'server.js'), 'committed');
    execSync('git add -A && git commit -m "initial"', { stdio: 'pipe' });

    const bundlePath = await createSourceBundle();
    try {
      const head = fs.readFileSync(bundlePath).subarray(0, 2);
      expect([...head]).toEqual([0x1f, 0x8b]);
      expect(bundlePath.endsWith('.tar.gz')).toBe(true);
      const listing = execSync(`tar -tzf ${bundlePath}`, { encoding: 'utf-8' });
      expect(listing.split('\n')).toContain('server.js');
      expect(listing).not.toContain('.git/');
    } finally {
      fs.unlinkSync(bundlePath);
    }
  });
});

describe('computeContentHash', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-hash-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should produce deterministic hash for same files', () => {
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(tmpDir, 'b.txt'), 'world');

    const hash1 = computeContentHash(tmpDir);
    const hash2 = computeContentHash(tmpDir);
    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA256 hex
  });

  it('should produce different hash for different content', () => {
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'v1');
    const hash1 = computeContentHash(tmpDir);

    fs.writeFileSync(path.join(tmpDir, 'a.txt'), 'v2');
    const hash2 = computeContentHash(tmpDir);

    expect(hash1).not.toBe(hash2);
  });

  it('should exclude node_modules', () => {
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'code');
    const hashWithout = computeContentHash(tmpDir);

    fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'x.js'), 'dep');
    const hashWith = computeContentHash(tmpDir);

    expect(hashWith).toBe(hashWithout);
  });

  it('should exclude .env files', () => {
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'code');
    const hashWithout = computeContentHash(tmpDir);

    fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET=abc');
    fs.writeFileSync(path.join(tmpDir, '.env.local'), 'LOCAL=xyz');
    const hashWith = computeContentHash(tmpDir);

    expect(hashWith).toBe(hashWithout);
  });

  it('should exclude loopscale.yaml from hash', () => {
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'code');
    const hashWithout = computeContentHash(tmpDir);

    fs.writeFileSync(path.join(tmpDir, 'loopscale.yaml'), 'project: test');
    const hashWith = computeContentHash(tmpDir);

    expect(hashWith).toBe(hashWithout);
  });

  it('should produce empty-dir hash for empty directory', () => {
    const hash = computeContentHash(tmpDir);
    expect(hash).toHaveLength(64);
    // SHA256 of empty input
    expect(hash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('should respect .loopscaleignore patterns', () => {
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'code');
    fs.writeFileSync(path.join(tmpDir, 'data.csv'), 'big data');
    const hashWithBoth = computeContentHash(tmpDir);

    fs.writeFileSync(path.join(tmpDir, '.loopscaleignore'), '*.csv');
    const hashIgnored = computeContentHash(tmpDir);

    expect(hashIgnored).not.toBe(hashWithBoth);
  });
});

describe('createTarBundle', () => {
  let tmpDir: string;
  const origCwd = process.cwd();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-tar-test-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should create a gzip tar file', async () => {
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'code');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    const tarPath = await createTarBundle();
    expect(fs.existsSync(tarPath)).toBe(true);
    expect(tarPath).toMatch(/\.tar\.gz$/);

    // Verify it starts with gzip magic bytes
    const buf = Buffer.alloc(2);
    const fd = fs.openSync(tarPath, 'r');
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    expect(buf[0]).toBe(0x1f);
    expect(buf[1]).toBe(0x8b);

    fs.unlinkSync(tarPath);
  });

  it('should exclude node_modules from tar', async () => {
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'code');
    fs.mkdirSync(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'pkg', 'x.js'), 'dep');

    const tarPath = await createTarBundle();
    expect(fs.existsSync(tarPath)).toBe(true);

    // Extract to verify contents
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-tar-extract-'));
    execSync(`tar xzf ${tarPath} -C ${extractDir}`, { stdio: 'pipe' });

    expect(fs.existsSync(path.join(extractDir, 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(extractDir, 'node_modules'))).toBe(false);

    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.unlinkSync(tarPath);
  });

  it('should work with empty directory (no files)', async () => {
    const tarPath = await createTarBundle();
    expect(fs.existsSync(tarPath)).toBe(true);
    fs.unlinkSync(tarPath);
  });
});

describe('getSourceIdentifier', () => {
  let tmpDir: string;
  const origCwd = process.cwd();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-srcid-test-'));
  });

  afterEach(() => {
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return git SHA when in a git repo', () => {
    process.chdir(tmpDir);
    execSync('git init', { stdio: 'pipe' });
    execSync('git config user.email "test@test.com"', { stdio: 'pipe' });
    execSync('git config user.name "Test"', { stdio: 'pipe' });
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'content');
    execSync('git add -A && git commit -m "init"', { stdio: 'pipe' });

    const id = getSourceIdentifier();
    expect(id).toHaveLength(40); // SHA1 hex
    expect(id).not.toMatch(/^ch-/);
  });

  it('should return content hash when not in a git repo', () => {
    process.chdir(tmpDir);
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'content');

    const id = getSourceIdentifier();
    expect(id).toMatch(/^ch-/);
    expect(id).toHaveLength(67); // "ch-" + 64 hex chars
  });

  it('should return content hash for git repo with no commits', () => {
    process.chdir(tmpDir);
    execSync('git init', { stdio: 'pipe' });
    fs.writeFileSync(path.join(tmpDir, 'file.txt'), 'content');

    const id = getSourceIdentifier();
    expect(id).toMatch(/^ch-/);
  });
});

describe('checkSensitiveFilesOnDisk', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-sensitive-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should detect .key files', () => {
    fs.writeFileSync(path.join(tmpDir, 'app.js'), 'code');
    fs.writeFileSync(path.join(tmpDir, 'server.key'), 'private key');

    const result = checkSensitiveFilesOnDisk(tmpDir);
    expect(result).toContain('server.key');
  });

  it('should detect .pem files', () => {
    fs.writeFileSync(path.join(tmpDir, 'cert.pem'), 'certificate');

    const result = checkSensitiveFilesOnDisk(tmpDir);
    expect(result).toContain('cert.pem');
  });

  it('should detect credentials files', () => {
    fs.writeFileSync(path.join(tmpDir, 'credentials.json'), '{}');

    const result = checkSensitiveFilesOnDisk(tmpDir);
    expect(result).toContain('credentials.json');
  });

  it('should return empty for safe files', () => {
    fs.writeFileSync(path.join(tmpDir, 'index.js'), 'code');
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{}');

    const result = checkSensitiveFilesOnDisk(tmpDir);
    expect(result).toHaveLength(0);
  });

  it('should skip files in ignored directories', () => {
    fs.mkdirSync(path.join(tmpDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'node_modules', 'secret.key'), 'dep key');

    const result = checkSensitiveFilesOnDisk(tmpDir);
    expect(result).toHaveLength(0);
  });
});
