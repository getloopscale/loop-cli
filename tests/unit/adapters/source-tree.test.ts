// SPDX-License-Identifier: MIT
// Copyright 2025-2026 The LoopScale Authors

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar';
import {
  createSourceArchive,
  packedDiffers,
  removeIfPresent,
  SourceArchiveError,
  findDeployDescriptor,
  getSourceProvenance,
  selectSource,
  sensitiveFilesIn,
  type SourceProvenance,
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

// The provenance of what a deploy of root would upload: the selection, packed.
async function provenanceOf(root: string): Promise<SourceProvenance> {
  const selection = selectSource(root);
  const archive = await createSourceArchive(root, selection.files);
  try {
    return await getSourceProvenance(root, selection, archive);
  } finally {
    archive.dispose();
  }
}

async function packed(root: string, files: string[]): Promise<string[]> {
  const archive = await createSourceArchive(root, files);
  try {
    return [...archiveEntries(archive.path).keys()].sort();
  } finally {
    archive.dispose();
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

    const files = selectSource(root).files;
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive.path);
      expect([...entries.keys()].sort()).toEqual(['.gitignore', 'loopscale.yaml', 'secret.pem', 'server.js', 'src/kept.js', 'untracked.js']);
      expect(entries.get('server.js')).toBe('changed locally');
      expect(entries.get('untracked.js')).toBe('never committed');
      expect(sensitiveFilesIn(files)).toEqual(['secret.pem']);
    } finally {
      archive.dispose();
    }
  });

  it('does not depend on the directory the command runs from', async () => {
    const cwd = process.cwd();
    try {
      process.chdir(path.join(root, 'src'));
      const fromSub = selectSource(root).files;
      process.chdir(repo);
      expect(selectSource(root).files).toEqual(fromSub);
      expect(fromSub).toContain('server.js');
      expect(fromSub).not.toContain('kept.js');
    } finally {
      process.chdir(cwd);
    }
  });

  it('names the commit it was taken from and whether the tree differs from it', async () => {
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await provenanceOf(root)).toEqual({ commit: head, treeModified: false });

    fs.writeFileSync(path.join(root, 'untracked.js'), 'never committed');
    expect(await provenanceOf(root)).toEqual({ commit: head, treeModified: true });

    // A change outside the project does not modify the project's tree.
    fs.rmSync(path.join(root, 'untracked.js'));
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed outside');
    expect(await provenanceOf(root)).toEqual({ commit: head, treeModified: false });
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

    const files = selectSource(root).files;
    expect(files).toEqual(['.gitignore', 'loopscale.yaml', 'server.js', 'src/kept.js']);
    const archive = await createSourceArchive(root, files);
    try {
      expect([...archiveEntries(archive.path).keys()].sort()).toEqual(files);
    } finally {
      archive.dispose();
    }
    // What git ignores is neither uploaded nor a local change.
    expect(await provenanceOf(root)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: false });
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

    const files = selectSource(root).files;
    expect(files).toEqual([
      '.gitignore', 'local.js', 'loopscale.yaml', 'server.js',
      'src/.gitignore', 'src/.loopscaleignore', 'src/keep.gen.js', 'src/kept.js', 'x.tmp',
    ]);
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive.path);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('src/keep.gen.js')).toBe('kept again');
    } finally {
      archive.dispose();
    }
  });

  // tar reads a name that starts with @ as another archive to append; npm scopes
  // start with one.
  it('packs files whose path starts with @ as files', async () => {
    fs.mkdirSync(path.join(root, '@scope', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, '@scope', 'pkg', 'index.js'), 'scoped');
    fs.writeFileSync(path.join(root, '@notes'), 'a file');

    const files = selectSource(root).files;
    expect(files).toEqual(expect.arrayContaining(['@notes', '@scope/pkg/index.js']));
    const archive = await createSourceArchive(root, files);
    try {
      const entries = archiveEntries(archive.path);
      expect([...entries.keys()].sort()).toEqual(files);
      expect(entries.get('@scope/pkg/index.js')).toBe('scoped');
      expect(entries.get('@notes')).toBe('a file');
    } finally {
      archive.dispose();
    }
  });

  it('has no commit outside a git repository', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-plain-'));
    try {
      expect(await provenanceOf(plain)).toEqual({ commit: null, treeModified: false });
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
  it('finds the descriptor from a subdirectory of a project with no git', async () => {
    expect(findDeployDescriptor(path.join(dir, 'src', 'deep'))?.path).toBe(path.join(dir, 'loopscale.yaml'));
    expect(findDeployDescriptor(dir)?.path).toBe(path.join(dir, 'loopscale.yaml'));
  });
});

describe('selectSource and sensitiveFilesIn', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-select-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves out .env files and what .loopscaleignore names', async () => {
    fs.writeFileSync(path.join(dir, 'index.js'), 'app');
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=x');
    fs.writeFileSync(path.join(dir, '.env.production'), 'TOKEN=y');
    fs.writeFileSync(path.join(dir, 'big.bin'), 'large');
    fs.writeFileSync(path.join(dir, '.loopscaleignore'), 'big.bin\n');
    expect(selectSource(dir).files).toEqual(['.loopscaleignore', 'index.js']);
  });

  it('names the files whose name suggests a credential', async () => {
    expect(sensitiveFilesIn(['src/app.js', 'deploy.key', 'certs/server.pem', 'aws-credentials.json', 'README.md'])).toEqual([
      'deploy.key', 'certs/server.pem', 'aws-credentials.json',
    ]);
  });

  it('packs an empty selection as a valid gzip', async () => {
    const archive = await createSourceArchive(dir, []);
    try {
      expect([...fs.readFileSync(archive.path).subarray(0, 2)]).toEqual([0x1f, 0x8b]);
      expect(archiveEntries(archive.path).size).toBe(0);
    } finally {
      archive.dispose();
    }
  });
});

// The selection is the one git makes from the repository's own rules, and the
// provenance describes that selection, not whatever git status reports.
describe('the selection and its provenance follow the repository', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-selection-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'core.ignorecase', 'false');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    fs.writeFileSync(path.join(repo, 'server.js'), 'committed');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function commit(dir: string, message: string): void {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
  }

  it('reads info/exclude when the project is the repository root, and in a subproject', async () => {
    fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'local-only.txt\n');
    fs.writeFileSync(path.join(repo, 'local-only.txt'), 'mine');
    const sub = path.join(repo, 'services', 'shop');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'loopscale.yaml'), 'project: shop\napps: {}\n');
    commit(repo, 'subproject');
    fs.writeFileSync(path.join(sub, 'local-only.txt'), 'mine too');

    expect(selectSource(repo).files).not.toContain('local-only.txt');
    expect(await packed(repo, selectSource(repo).files)).not.toContain('local-only.txt');
    expect((await provenanceOf(repo)).treeModified).toBe(false);
    expect(selectSource(sub).files).toEqual(['loopscale.yaml']);
    expect((await provenanceOf(sub)).treeModified).toBe(false);
  });

  it('never uploads a .git entry, file or directory, at any level', async () => {
    const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-submodule-'));
    try {
      git(lib, 'init', '-q');
      git(lib, 'config', 'user.email', 'test@test.com');
      git(lib, 'config', 'user.name', 'Test');
      fs.writeFileSync(path.join(lib, 'lib.js'), 'library');
      commit(lib, 'lib');
      git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
      fs.writeFileSync(path.join(repo, '.loopscaleignore'), '!.git\n!.git/\n');
      commit(repo, 'submodule');
      const worktree = path.join(repo, '..', path.basename(repo) + '-wt');
      git(repo, 'worktree', 'add', '-q', worktree);
      try {
        for (const root of [repo, worktree]) {
          const files = selectSource(root).files;
          expect(files.filter((f) => f === '.git' || f.startsWith('.git/') || f.endsWith('/.git') || f.includes('/.git/'))).toEqual([]);
          if (root === repo) expect(files).toContain('vendor/lib/lib.js');
          expect((await packed(root, files)).filter((f) => f.split('/').includes('.git'))).toEqual([]);
        }
      } finally {
        git(repo, 'worktree', 'remove', '--force', worktree);
      }
    } finally {
      fs.rmSync(lib, { recursive: true, force: true });
    }
  });

  it('marks the tree modified when a file it uploads is not in the commit, even one the user ignores globally', async () => {
    const globalExcludes = path.join(repo, '..', path.basename(repo) + '-excludes');
    fs.writeFileSync(globalExcludes, 'notes.txt\n');
    try {
      git(repo, 'config', 'core.excludesFile', globalExcludes);
      fs.writeFileSync(path.join(repo, 'notes.txt'), 'uploaded, never committed');
      expect(selectSource(repo).files).toContain('notes.txt');
      expect((await provenanceOf(repo)).treeModified).toBe(true);
    } finally {
      fs.rmSync(globalExcludes, { force: true });
    }
  });

  it('keeps the tree clean when what differs is left out of the upload', async () => {
    fs.writeFileSync(path.join(repo, '.loopscaleignore'), 'scratch/\n');
    commit(repo, 'ignore scratch');
    fs.mkdirSync(path.join(repo, 'scratch'));
    fs.writeFileSync(path.join(repo, 'scratch', 'draft.js'), 'not uploaded');
    expect((await provenanceOf(repo)).treeModified).toBe(false);
  });

  it('marks the tree modified when a committed file it would upload is gone', async () => {
    fs.rmSync(path.join(repo, 'server.js'));
    expect((await provenanceOf(repo)).treeModified).toBe(true);
  });

  it('matches patterns with the case sensitivity of the repository', async () => {
    fs.writeFileSync(path.join(repo, '.gitignore'), 'Config/\n');
    const nested = path.join(repo, 'src');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, '.gitignore'), 'Fixtures.json\n');
    fs.writeFileSync(path.join(nested, 'fixtures.json'), 'needed');
    fs.writeFileSync(path.join(nested, 'Fixtures.json'), 'excluded');
    for (const dir of ['config', 'Config']) {
      fs.mkdirSync(path.join(repo, dir));
      fs.writeFileSync(path.join(repo, dir, 'app.json'), dir);
    }
    const sub = path.join(repo, 'svc');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'loopscale.yaml'), 'project: svc\n');
    fs.mkdirSync(path.join(sub, 'config'));
    fs.writeFileSync(path.join(sub, 'config', 'app.json'), 'svc');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'Config/\nsvc/Config/\n');

    expect(selectSource(repo).files).toEqual(expect.arrayContaining(['config/app.json', 'src/fixtures.json']));
    expect(selectSource(repo).files).not.toContain('Config/app.json');
    expect(selectSource(repo).files).not.toContain('src/Fixtures.json');
    expect(selectSource(sub).files).toContain('config/app.json');

    git(repo, 'config', 'core.ignorecase', 'true');
    expect(selectSource(repo).files).not.toContain('config/app.json');
    expect(selectSource(repo).files).not.toContain('src/fixtures.json');
    expect(selectSource(sub).files).not.toContain('config/app.json');
  });
});

describe('the archive of a selection', () => {
  it('has the same bytes whatever the modification times of its files', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-mtime-'));
    try {
      fs.writeFileSync(path.join(root, 'a.js'), 'same');
      const first = await createSourceArchive(root, ['a.js']);
      fs.utimesSync(path.join(root, 'a.js'), new Date(2001, 1, 1), new Date(2001, 1, 1));
      const second = await createSourceArchive(root, ['a.js']);
      try {
        expect(fs.readFileSync(second.path).equals(fs.readFileSync(first.path))).toBe(true);
      } finally {
        first.dispose();
        second.dispose();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// Environment files never go up and are always flagged, whatever the case of
// their name and whatever the repository's core.ignorecase says: a case-sensitive
// repository must not turn .ENV into a file the deploy carries.
describe('environment files', () => {
  const envFiles = ['.ENV', '.Env.production', 'config/.env.LOCAL', '.env.', 'config/.ENV.'];
  function withEnvFiles(root: string): void {
    fs.mkdirSync(path.join(root, 'config'), { recursive: true });
    fs.writeFileSync(path.join(root, 'loopscale.yaml'), 'project: shop\n');
    for (const f of envFiles) fs.writeFileSync(path.join(root, f), 'TOKEN=1');
  }

  it('are left out in a case-sensitive repository and outside git', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-env-git-'));
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-env-plain-'));
    try {
      git(repo, 'init', '-q');
      git(repo, 'config', 'core.ignorecase', 'false');
      for (const root of [repo, plain]) {
        withEnvFiles(root);
        const files = selectSource(root).files;
        expect(files).toEqual(['loopscale.yaml']);
        expect(await packed(root, files)).toEqual(['loopscale.yaml']);
      }
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('are flagged by the sensitive-file warning whatever their case', () => {
    const names = ['.ENV', 'a/.Env.production', 'certs/KEY.PEM', 'ID_RSA', 'store.KEYSTORE'];
    expect(sensitiveFilesIn(names)).toEqual(names);
  });
});

// The provenance describes the bytes the archive holds, compared with the blobs
// of the commit it names: neither git's index flags nor a change on disk after
// the pack can make it say clean for an archive that differs.
describe('the provenance of a packed source', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-provenance-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\n');
    fs.writeFileSync(path.join(repo, 'server.js'), 'committed');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('sees a change git was told to assume unchanged', async () => {
    git(repo, 'update-index', '--assume-unchanged', 'server.js');
    fs.writeFileSync(path.join(repo, 'server.js'), 'changed under assume-unchanged');
    expect(await provenanceOf(repo)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: true });
  });

  it('describes the archive, not the disk after it was packed', async () => {
    const selection = selectSource(repo);
    fs.writeFileSync(path.join(repo, 'server.js'), 'changed before the pack');
    const changed = await createSourceArchive(repo, selection.files);
    fs.writeFileSync(path.join(repo, 'server.js'), 'committed');
    try {
      expect((await getSourceProvenance(repo, selection, changed)).treeModified).toBe(true);
    } finally {
      changed.dispose();
    }
    const clean = await createSourceArchive(repo, selection.files);
    fs.writeFileSync(path.join(repo, 'server.js'), 'changed after the pack');
    try {
      expect((await getSourceProvenance(repo, selection, clean)).treeModified).toBe(false);
    } finally {
      clean.dispose();
    }
  });

  it('sees a committed link that is now a regular file with the same bytes', async () => {
    fs.symlinkSync('server.js', path.join(repo, 'current.js'));
    git(repo, 'add', 'current.js');
    git(repo, 'commit', '-q', '-m', 'link');
    fs.rmSync(path.join(repo, 'current.js'));
    // The blob of a link is its target: the file has the link's blob id.
    fs.writeFileSync(path.join(repo, 'current.js'), 'server.js');

    expect(await provenanceOf(repo)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: true });
  });

  it('sees an executable bit the commit does not have', async () => {
    fs.chmodSync(path.join(repo, 'server.js'), 0o755);
    git(repo, 'config', 'core.fileMode', 'false');
    expect((await provenanceOf(repo)).treeModified).toBe(true);
  });
});

// Only an expected absence (no repository, no ignore file) is read as nothing;
// any other failure to read the repository stops the deploy.
describe('reading the repository', () => {
  let repo: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-discovery-'));
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\n');
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.chmodSync(path.join(repo, '.git', 'info'), 0o755);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('fails when git fails for another reason than a missing repository', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-fake-git-'));
    try {
      fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "fatal: detected dubious ownership in repository" >&2\nexit 128\n', { mode: 0o755 });
      process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
      expect(() => selectSource(repo).files).toThrow(/dubious ownership/);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('fails when the exclude file of the repository cannot be read', () => {
    fs.chmodSync(path.join(repo, '.git', 'info'), 0o000);
    expect(() => selectSource(repo).files).toThrow();
  });
});

// What the deploy says it reads: the .gitignore files from the repository root
// down, and the .loopscaleignore files from the project directory down only.
it('reads the .gitignore above the project but not a .loopscaleignore above it', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-ancestors-'));
  try {
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'by-git.txt\n');
    fs.writeFileSync(path.join(repo, '.loopscaleignore'), 'by-loopscale.txt\n');
    const project = path.join(repo, 'app');
    fs.mkdirSync(project);
    for (const f of ['loopscale.yaml', 'by-git.txt', 'by-loopscale.txt']) fs.writeFileSync(path.join(project, f), f);
    const files = selectSource(project).files;
    expect(await packed(project, files)).toEqual(['by-loopscale.txt', 'loopscale.yaml']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The provenance leaves out what the selection left out, as the rules were when
// the files were selected: a rule changed on disk after the pack, either way,
// changes nothing.
describe('the rules the provenance applies', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-rules-'));
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\n');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'committed notes');
    fs.writeFileSync(path.join(repo, 'generated.txt'), 'committed output');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'generated.txt\n');
    git(repo, 'add', '-A');
    git(repo, 'add', '-f', 'generated.txt');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('keeps out a committed file the selection left out, though a rule takes it back after the pack', async () => {
    const selection = selectSource(repo);
    expect(selection.files).not.toContain('generated.txt');
    const archive = await createSourceArchive(repo, selection.files);
    try {
      fs.writeFileSync(path.join(repo, '.gitignore'), '');
      expect(await getSourceProvenance(repo, selection, archive)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: false });
    } finally {
      archive.dispose();
    }
  });

  it('counts a committed file missing from the selection, though a rule leaves it out after the pack', async () => {
    fs.unlinkSync(path.join(repo, 'notes.txt'));
    const selection = selectSource(repo);
    const archive = await createSourceArchive(repo, selection.files);
    try {
      fs.writeFileSync(path.join(repo, '.loopscaleignore'), 'notes.txt\n');
      expect((await getSourceProvenance(repo, selection, archive)).treeModified).toBe(true);
    } finally {
      archive.dispose();
    }
  });
});

// A repository made with --object-format=sha256 names its blobs with SHA-256.
describe('the provenance in a SHA-256 repository', () => {
  let repo: string;

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-sha256-'));
    git(repo, 'init', '-q', '--object-format=sha256');
    git(repo, 'config', 'user.email', 'test@test.com');
    git(repo, 'config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\n');
    fs.writeFileSync(path.join(repo, 'server.js'), 'committed');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('reports a clean tree as clean', async () => {
    expect(git(repo, 'rev-parse', '--show-object-format')).toBe('sha256');
    expect(await provenanceOf(repo)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: false });
  });

  it('reports a changed tree as modified', async () => {
    fs.writeFileSync(path.join(repo, 'server.js'), 'changed');
    expect(await provenanceOf(repo)).toEqual({ commit: git(repo, 'rev-parse', 'HEAD'), treeModified: true });
  });
});

describe('where the repository is', () => {
  const made: string[] = [];
  const dir = (prefix: string): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    made.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  // A .git that points at a repository that is not there is a broken
  // repository, not the absence of one: deploying it as plain files would drop
  // its ignore rules and its commit without a word.
  it('fails when .git points at a repository that is not there', () => {
    const project = dir('loopscale-broken-git-');
    fs.writeFileSync(path.join(project, 'loopscale.yaml'), 'project: shop\n');
    fs.writeFileSync(path.join(project, '.git'), `gitdir: ${path.join(project, 'gone', '.git')}\n`);
    // git 2.43 says "not a git repository: <gitdir>", later ones "gitfile does not
    // point to a valid repository: <.git>"; both name a path under the project.
    expect(() => selectSource(project)).toThrow(project);
    expect(() => findDeployDescriptor(project)).toThrow(project);
  });

  // A directory whose name starts with two dots is inside the repository.
  it('reads the repository of a project in a directory named ..app', () => {
    const repo = dir('loopscale-dotdot-');
    git(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'by-git.txt\n');
    const project = path.join(repo, '..app');
    fs.mkdirSync(project);
    for (const f of ['loopscale.yaml', 'by-git.txt']) fs.writeFileSync(path.join(project, f), f);
    expect(selectSource(project).files).toEqual(['loopscale.yaml']);
  });
});

// The archive holds the project's bytes: nobody else reads it, and nothing of
// it outlives the deploy, whether the pack succeeds or not.
describe('the temporary archive', () => {
  let tmp: string;
  let project: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-tmpdir-'));
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-project-'));
    fs.writeFileSync(path.join(project, 'a.js'), 'a');
    fs.writeFileSync(path.join(project, 'b.js'), 'b');
  });

  afterEach(() => {
    fs.chmodSync(project, 0o700);
    for (const f of fs.readdirSync(project)) fs.chmodSync(path.join(project, f), 0o600);
    fs.rmSync(project, { recursive: true, force: true });
    for (const d of fs.readdirSync(tmp)) fs.chmodSync(path.join(tmp, d), 0o700);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('is readable by its owner only, in a directory of its own', async () => {
    const archive = await createSourceArchive(project, ['a.js', 'b.js'], tmp);
    try {
      expect(path.dirname(path.dirname(archive.path))).toBe(tmp);
      expect(fs.statSync(archive.path).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(archive.path)).mode & 0o777).toBe(0o700);
    } finally {
      archive.dispose();
    }
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('leaves nothing behind when the pack fails', async () => {
    fs.chmodSync(path.join(project, 'b.js'), 0o000);

    await expect(createSourceArchive(project, ['a.js', 'b.js'], tmp)).rejects.toThrow(/EACCES/);

    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('is removed once, and a removal that fails is reported', async () => {
    const archive = await createSourceArchive(project, ['a.js'], tmp);
    fs.chmodSync(path.dirname(archive.path), 0o500);
    expect(() => archive.dispose()).toThrow(/EACCES/);
    fs.chmodSync(path.dirname(archive.path), 0o700);
    archive.dispose();
    expect(() => archive.dispose()).not.toThrow();
    expect(() => removeIfPresent(path.join(tmp, 'never-made'))).not.toThrow();
  });
});

// The archive the deploy uploads is the selection, file for file: what changed
// on disk between the selection and the pack stops the deploy, with or without
// git, and nothing in it is a link the platform would refuse.
describe('the archive and the selection', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-selection-'));
    fs.writeFileSync(path.join(project, 'a.js'), 'a');
    fs.writeFileSync(path.join(project, 'b.js'), 'b');
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  async function entryTypes(archive: string): Promise<Record<string, string>> {
    const types: Record<string, string> = {};
    await tar.t({ file: archive, onReadEntry: (entry) => { types[entry.path] = entry.type; } });
    return types;
  }

  it('packs a file with another hard link as a regular file with its bytes', async () => {
    fs.rmSync(path.join(project, 'b.js'));
    fs.linkSync(path.join(project, 'a.js'), path.join(project, 'b.js'));

    const archive = await createSourceArchive(project, ['a.js', 'b.js']);
    try {
      expect(await entryTypes(archive.path)).toEqual({ './a.js': 'File', './b.js': 'File' });
      expect(Object.fromEntries(archiveEntries(archive.path))).toEqual({ 'a.js': 'a', 'b.js': 'a' });
      expect([...archive.files.keys()].sort()).toEqual(['a.js', 'b.js']);
    } finally {
      archive.dispose();
    }
  });

  it('fails when a selected file is gone before the pack', async () => {
    fs.rmSync(path.join(project, 'b.js'));

    await expect(createSourceArchive(project, ['a.js', 'b.js'])).rejects.toThrow(/ENOENT/);
  });

  it('fails when a selected file became a directory or a link, outside git', async () => {
    fs.rmSync(path.join(project, 'b.js'));
    fs.mkdirSync(path.join(project, 'b.js'));
    await expect(createSourceArchive(project, ['a.js', 'b.js'])).rejects.toThrow(SourceArchiveError);

    fs.rmdirSync(path.join(project, 'b.js'));
    fs.symlinkSync('a.js', path.join(project, 'b.js'));
    const refused = createSourceArchive(project, ['a.js', 'b.js']);
    await expect(refused).rejects.toThrow(SourceArchiveError);
    await expect(refused).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  });

  it('fails when a selected file became a link, in a git repository', async () => {
    git(project, 'init', '-q');
    fs.rmSync(path.join(project, 'b.js'));
    fs.symlinkSync('a.js', path.join(project, 'b.js'));

    await expect(createSourceArchive(project, ['a.js', 'b.js'])).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  });
});

// The platform refuses an archive that expands past its limits; the CLI applies
// the same limits while it reads the archive, before the upload.
describe('the limits of an archive', () => {
  let project: string;
  let tmp: string;
  const limits = { entries: 2, fileBytes: 4, totalBytes: 6 };

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-limits-'));
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-limits-tmp-'));
  });

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function write(files: Record<string, string>): string[] {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(project, name), text);
    return Object.keys(files).sort();
  }

  it('accepts a source at the limits and records its size', async () => {
    const archive = await createSourceArchive(project, write({ 'a.js': 'aaaa', 'b.js': 'bb' }), tmp, limits);
    try {
      expect(archive.size).toBe(fs.statSync(archive.path).size);
    } finally {
      archive.dispose();
    }
  });

  it.each([
    ['more files than the platform extracts', { 'a.js': 'a', 'b.js': 'b', 'c.js': 'c' }],
    ['a file larger than the platform extracts', { 'a.js': 'aaaaa' }],
    ['more bytes in all than the platform extracts', { 'a.js': 'aaaa', 'b.js': 'bbb' }],
  ])('refuses %s and leaves nothing behind', async (_case, files) => {
    const refused = createSourceArchive(project, write(files), tmp, limits);

    await expect(refused).rejects.toMatchObject({ code: 'BUNDLE_TOO_LARGE' });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  // The platform's canonical archive also names each directory a file sits in,
  // and counts it against the same limit: two files in one directory are three
  // entries there.
  it('counts the directories the files sit in against the entry limit', async () => {
    fs.mkdirSync(path.join(project, 'src'));
    fs.writeFileSync(path.join(project, 'src', 'a.js'), 'a');
    const one = await createSourceArchive(project, ['src/a.js'], tmp, limits);
    one.dispose();

    fs.writeFileSync(path.join(project, 'src', 'b.js'), 'b');
    const refused = createSourceArchive(project, ['src/a.js', 'src/b.js'], tmp, limits);

    await expect(refused).rejects.toMatchObject({ code: 'BUNDLE_TOO_LARGE' });
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('counts every ancestor directory of a nested file', async () => {
    fs.mkdirSync(path.join(project, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'lib', 'a.js'), 'a');

    const refused = createSourceArchive(project, ['src/lib/a.js'], tmp, limits);

    await expect(refused).rejects.toMatchObject({ code: 'BUNDLE_TOO_LARGE' });
  });
});

describe('packedDiffers', () => {
  it('compares the bytes read before the pack with the file the archive holds', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-differs-'));
    try {
      fs.writeFileSync(path.join(project, 'loopscale.yaml'), 'project: shop\n');
      const archive = await createSourceArchive(project, ['loopscale.yaml']);
      try {
        const file = path.join(project, 'loopscale.yaml');
        expect(packedDiffers(archive, project, file, Buffer.from('project: shop\n'))).toBe(false);
        expect(packedDiffers(archive, project, file, Buffer.from('project: edited\n'))).toBe(true);
        expect(packedDiffers(archive, project, file, undefined)).toBe(true);
        expect(packedDiffers(archive, project, path.join(project, 'other.json'), Buffer.from('x'))).toBe(false);
      } finally {
        archive.dispose();
      }
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

// What git reports is read as git means it: names are not trimmed, a deploy root
// under an ignored directory takes nothing back, a branch with no commit is told
// from a HEAD that names a missing object, and an environment file is matched
// whatever its name holds after the dot.
describe('residual cases of reading the repository', () => {
  let base: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'loopscale-residual-'));
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  function repoAt(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'test@test.com');
    git(dir, 'config', 'user.name', 'Test');
  }

  it('reads a repository whose directory name ends in a space', async () => {
    const repo = path.join(base, 'shop ');
    repoAt(repo);
    fs.writeFileSync(path.join(repo, 'loopscale.yaml'), 'project: shop\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');

    expect(findDeployDescriptor(repo)?.path).toBe(path.join(repo, 'loopscale.yaml'));
    expect(selectSource(repo).files).toEqual(['loopscale.yaml']);
    expect((await provenanceOf(repo)).treeModified).toBe(false);
  });

  it('takes nothing back under a deploy root that an ignore file above it excludes', () => {
    const repo = path.join(base, 'repo');
    repoAt(repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'services/\n');
    const root = path.join(repo, 'services', 'shop');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'server.js'), 'x');
    fs.writeFileSync(path.join(root, '.loopscaleignore'), '!server.js\n');

    const selection = selectSource(root);

    expect(selection.files).toEqual([]);
    expect(selection.excludes('server.js')).toBe(true);
  });

  it('has no commit on a branch with none yet, and fails when HEAD names a missing object', async () => {
    const repo = path.join(base, 'repo');
    repoAt(repo);
    fs.writeFileSync(path.join(repo, 'a.js'), 'a');
    expect((await provenanceOf(repo)).commit).toBeNull();

    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'initial');
    fs.writeFileSync(path.join(repo, '.git', 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`);
    await expect(provenanceOf(repo)).rejects.toThrow(/HEAD/);
  });

  it('leaves out an environment file whose name has a line break after the dot', () => {
    const dir = path.join(base, 'plain');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.js'), 'a');
    fs.writeFileSync(path.join(dir, '.env.\nproduction'), 'SECRET=1');

    expect(selectSource(dir).files).toEqual(['a.js']);
  });
});
