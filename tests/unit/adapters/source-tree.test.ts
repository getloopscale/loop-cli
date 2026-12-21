// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  createSourceArchive,
  findDeployDescriptor,
  getSourceProvenance,
  selectSourceFiles,
  sensitiveFilesIn,
} from '../../../src/adapters/source-tree';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function archiveEntries(archive: string): Map<string, string> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-unpacked-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', out]);
    const entries = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else entries.set(path.relative(out, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf-8'));
      }
    };
    walk(out);
    return entries;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

describe('the source a deploy uploads', () => {
  let repo: string;
  let root: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-source-tree-'));
    root = path.join(repo, 'services', 'shop');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'README.md'), 'outside the project');
    fs.writeFileSync(path.join(root, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    fs.writeFileSync(path.join(root, 'server.js'), 'committed');
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n');
    fs.writeFileSync(path.join(root, 'src', 'kept.js'), 'kept');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  // What is uploaded is the working tree under the descriptor, local changes and
  // untracked files included, minus what an ignore file excludes. The warning about
  // sensitive files inspects that same selection.
  it('packs the working tree under the descriptor, with local changes and untracked files', async () => {
    fs.writeFileSync(path.join(root, 'server.js'), 'changed locally');
    fs.writeFileSync(path.join(root, 'untracked.js'), 'never committed');
    fs.writeFileSync(path.join(root, 'ignored.txt'), 'ignored');
    fs.writeFileSync(path.join(root, 'secret.pem'), 'untracked key');
    fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), 'dependency');

    const files = selectSourceFiles(root);
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(['.gitignore', 'loopscale.yaml', 'secret.pem', 'server.js', 'src/kept.js', 'untracked.js']);
      expect(entries.get('server.js')).toBe('changed locally');
      expect(entries.get('untracked.js')).toBe('never committed');
      expect(sensitiveFilesIn(files)).toEqual(['secret.pem']);
    } finally {
      fs.unlinkSync(archive);
    }
  });

  it('does not depend on the directory the command runs from', () => {
    const cwd = process.cwd();
    try {
      process.chdir(path.join(root, 'src'));
      const fromSub = selectSourceFiles(root);
      process.chdir(repo);
      expect(selectSourceFiles(root)).toEqual(fromSub);
      expect(fromSub).toContain('server.js');
      expect(fromSub).not.toContain('kept.js');
    } finally {
      process.chdir(cwd);
    }
  });

  it('names the commit it was taken from and whether the tree differs from it', () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(getSourceProvenance(root)).toEqual({ commit: head, treeModified: false });

    fs.writeFileSync(path.join(root, 'untracked.js'), 'never committed');
    expect(getSourceProvenance(root)).toEqual({ commit: head, treeModified: true });

    // A change outside the project does not modify the project's tree.
    fs.rmSync(path.join(root, 'untracked.js'));
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed outside');
    expect(getSourceProvenance(root)).toEqual({ commit: head, treeModified: false });
  });

  // An ignore file applies to the directory it sits in and below, with its
  // patterns relative to that directory, as git reads it: the ones between the
  // repository root and the project, and the ones inside the project.
  it('honours the ignore files above the project, each relative to its own directory', async () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.secret\nservices/shop/local-only.txt\n/server.js\n');
    fs.writeFileSync(path.join(repo, 'services', '.gitignore'), '/shop/cache/\n');
    fs.writeFileSync(path.join(root, 'app.secret'), 'token');
    fs.writeFileSync(path.join(root, 'local-only.txt'), 'mine');
    fs.mkdirSync(path.join(root, 'cache'));
    fs.writeFileSync(path.join(root, 'cache', 'x.js'), 'cached');
    git(repo, 'add', '.gitignore', 'services/.gitignore');
    git(repo, 'commit', '-q', '-m', 'ignores');

    const files = selectSourceFiles(root);
    expect(files).toEqual(['.gitignore', 'loopscale.yaml', 'server.js', 'src/kept.js']);
    const archive = await createSourceArchive(root, files);
    try {
      expect([...archiveEntries(archive).keys()].sort()).toEqual(files);
    } finally {
      fs.unlinkSync(archive);
    }
    // What git ignores is neither uploaded nor a local change.
    expect(getSourceProvenance(root)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: false });
  });

  it('honours the ignore files inside the project, each relative to its own directory', async () => {
    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n*.gen.js\n');
    fs.writeFileSync(path.join(root, 'src', '.gitignore'), '/local.js\n*.tmp\n!keep.gen.js\n');
    fs.writeFileSync(path.join(root, 'src', '.loopscaleignore'), 'fixtures/\n');
    fs.writeFileSync(path.join(root, 'src', 'local.js'), 'excluded');
    fs.writeFileSync(path.join(root, 'local.js'), 'kept');
    fs.mkdirSync(path.join(root, 'src', 'deep', 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'deep', 'x.tmp'), 'excluded');
    fs.writeFileSync(path.join(root, 'src', 'deep', 'fixtures', 'big.json'), 'excluded');
    fs.writeFileSync(path.join(root, 'x.tmp'), 'kept');
    fs.writeFileSync(path.join(root, 'other.gen.js'), 'excluded');
    fs.writeFileSync(path.join(root, 'src', 'keep.gen.js'), 'kept again');

    const files = selectSourceFiles(root);
    expect(files).toEqual([
      '.gitignore', 'local.js', 'loopscale.yaml', 'server.js',
      'src/.gitignore', 'src/.loopscaleignore', 'src/keep.gen.js', 'src/kept.js', 'x.tmp',
    ]);
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('src/keep.gen.js')).toBe('kept again');
    } finally {
      fs.unlinkSync(archive);
    }
  });

  // tar reads a name that starts with @ as another archive to append; npm scopes
  // start with one.
  it('packs files whose path starts with @ as files', async () => {
    fs.mkdirSync(path.join(root, '@scope', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, '@scope', 'pkg', 'index.js'), 'scoped');
    fs.writeFileSync(path.join(root, '@notes'), 'a file');

    const files = selectSourceFiles(root);
    expect(files).toEqual(expect.arrayContaining(['@notes', '@scope/pkg/index.js']));
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('@scope/pkg/index.js')).toBe('scoped');
      expect(entries.get('@notes')).toBe('a file');
    } finally {
      fs.unlinkSync(archive);
    }
  });

  it('has no commit outside a git repository', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-plain-'));
    try {
      expect(getSourceProvenance(plain)).toEqual({ commit: null, treeModified: false });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('findDeployDescriptor', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-descriptor-'));
    fs.writeFileSync(path.join(dir, 'loopscale.yaml'), 'project: shop\napps:\n  web:\n    path: .\n');
    fs.mkdirSync(path.join(dir, 'src', 'deep'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Without git there is no repository root to stop at: the search walks up to the
  // filesystem root, so a deploy from a subdirectory finds the project's descriptor.
  it('finds the descriptor from a subdirectory of a project with no git', () => {
    expect(findDeployDescriptor(path.join(dir, 'src', 'deep'))?.path).toBe(path.join(dir, 'loopscale.yaml'));
    expect(findDeployDescriptor(dir)?.path).toBe(path.join(dir, 'loopscale.yaml'));
  });
});

describe('selectSourceFiles and sensitiveFilesIn', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-select-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves out .env files and what .loopscaleignore names', () => {
    fs.writeFileSync(path.join(dir, 'index.js'), 'app');
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=x');
    fs.writeFileSync(path.join(dir, '.env.production'), 'TOKEN=y');
    fs.writeFileSync(path.join(dir, 'big.bin'), 'large');
    fs.writeFileSync(path.join(dir, '.loopscaleignore'), 'big.bin\n');
    expect(selectSourceFiles(dir)).toEqual(['.loopscaleignore', 'index.js']);
  });

  it('names the files whose name suggests a credential', () => {
    expect(sensitiveFilesIn(['src/app.js', 'deploy.key', 'certs/server.pem', 'aws-credentials.json', 'README.md'])).toEqual([
      'deploy.key', 'certs/server.pem', 'aws-credentials.json',
    ]);
  });

  it('packs an empty selection as a valid gzip', async () => {
    const archive = await createSourceArchive(dir, []);
    try {
      expect([...fs.readFileSync(archive).subarray(0, 2)]).toEqual([0x1f, 0x8b]);
      expect(archiveEntries(archive).size).toBe(0);
    } finally {
      fs.unlinkSync(archive);
    }
  });
});
